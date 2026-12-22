// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * pcdisplay_bridge — goggles side of the PC Display mod (DJI Goggles 3 as a USB PC display
 * with head tracking).
 *
 *   PC ──link stream (core.link, tg_stream.h)──► pcdisplay_bridge ──► hw decode
 *                                                      ──► VIDEO0 plane / GFX1 pane
 *   PC ◄── head pose / frame stats ── pcdisplay_bridge ◄── MCU head attitude (hub, 100 Hz)
 *
 * Started from the More menu (tinkerglass core.menu) or by a launch request (the PC app and the
 * web app through the control link, `tg dev open pcdisplay`): the same way, the same binary. Once it
 * listens on its stream socket it writes its pid to $TG_RUN_DIR/ready (core.link answers a Launch
 * then; the PC opens its stream next). A TCP listener (-p) is for host tests only. While a stream is shown it holds
 * the GUI-hide lease of core.display. Writes only its run dir ($TG_RUN_DIR, default
 * tinkerglass's run/pcdisplay); never touches partitions, /system or /vendor. The bridge
 * protocol is the one of eyepiece-pc (docs there; schema: eyepiece-rpc.proto next to this mod).
 * See mods/pcdisplay/README.md.
 */
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/input.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#if defined(__ANDROID__)
#include <sys/system_properties.h>
#endif
#include "bridge.h"
#include "tg_contract.h"
#include "tg_status.h"
#include "tg_stream.h"
#include "waiting_h264.h"

/* ---- options ------------------------------------------------------------ */
static int  opt_port = -1;          /* -p: TCP for host tests; normal use is the link stream only */
static int  opt_fb_w = 1920, opt_fb_h = 1080;
static int  opt_cvt_threads = 4;
static int  opt_video = 1, opt_headtrack = 1, opt_back = 0, opt_once = 0, opt_mcu_stop = 0;
static int  opt_any_addr = 0, opt_null_dec = 0;
/* VC8000D + zero-copy scan-out on both eyes (measured on device: 60 fps, decode 2.7 ms). */
static int  opt_hw_frames = 12, opt_hw_sync = -1;
static int  opt_hw_frames_set;
static int  opt_direct = 1;  /* -O VOP mask (VOP0 drives both eyes via DSI2DSI) */
static hwdec_tune_t opt_hw_tune = { .no_reorder = 1 };
static const char *opt_log = NULL;   /* default: tmp_path("bridge.log") */
#define FIRST_CLIENT_S 20            /* -1: the PC connects within a second after its Launch */

#if defined(__ANDROID__)
static int g_restore_arhome;
static int wait_arhome_state(const char *expected) {
    char state[PROP_VALUE_MAX];
    for (int i = 0; i < 50; i++) {
        if (__system_property_get("init.svc.dji_arhome", state) > 0 &&
            !strcmp(state, expected))
            return 0;
        usleep(100000);
    }
    return -1;
}

static int stop_arhome_for_gfx1(void) {
    char enabled[PROP_VALUE_MAX], state[PROP_VALUE_MAX];
    if (__system_property_get("dji.arhome_service", enabled) <= 0 ||
        __system_property_get("init.svc.dji_arhome", state) <= 0) {
        vlog("cannot read dji_arhome service state; refusing GFX1 output");
        return -1;
    }
    if (!strcmp(enabled, "0")) {
        if (strcmp(state, "stopped") && wait_arhome_state("stopped") < 0) {
            vlog("dji_arhome did not stop after being disabled; refusing GFX1 output");
            return -1;
        }
        vlog("dji_arhome already disabled; leaving its state unchanged");
        return 0;
    }
    if (strcmp(enabled, "1")) {
        vlog("unexpected dji.arhome_service value '%s'; refusing GFX1 output", enabled);
        return -1;
    }
    if (!strcmp(state, "stopped")) {
        vlog("dji_arhome is not running; leaving its state unchanged");
        return 0;
    }
    if (strcmp(state, "running")) {
        vlog("dji_arhome state is '%s'; refusing GFX1 output", state);
        return -1;
    }
    if (__system_property_set("dji.arhome_service", "0") != 0) {
        vlog("failed to stop dji_arhome service");
        return -1;
    }
    g_restore_arhome = 1;
    if (wait_arhome_state("stopped") < 0) {
        vlog("dji_arhome did not stop; restoring its enabled state");
        return -1;
    }
    vlog("stopped dji_arhome for GFX1; will restore it on bridge exit");
    return 0;
}

static void restore_arhome(void) {
    if (!g_restore_arhome) return;
    if (__system_property_set("dji.arhome_service", "1") != 0) {
        vlog("failed to restore dji_arhome; run: setprop dji.arhome_service 1");
        return;
    }
    g_restore_arhome = 0;
    if (wait_arhome_state("running") < 0)
        vlog("dji_arhome restore requested but service did not reach running state");
    else
        vlog("restored dji_arhome service");
}
#else
static int stop_arhome_for_gfx1(void) { return 0; }
static void restore_arhome(void) {}
#endif

/* ---- logging / time ------------------------------------------------------ */
#define BRIDGE_LOG_MAX (1L << 20)   /* bytes per file; at most two files */
static FILE *g_log;
static pthread_mutex_t g_log_mu = PTHREAD_MUTEX_INITIALIZER;
static volatile sig_atomic_t g_exit;

uint64_t now_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000u + (uint64_t)ts.tv_nsec / 1000u;
}

static void send_log_to_client(const char *s);

const char *tmp_path(const char *name) {
    /* a few distinct names, each resolved once — static per-name storage */
    static struct { const char *name; char path[256]; } cache[8];
    for (int i = 0; i < 8; i++) {
        if (cache[i].name == name) return cache[i].path;
        if (!cache[i].name) {
            /* core.menu and eyepiece-pc set TG_RUN_DIR (run/pcdisplay) */
            const char *d = getenv("TG_RUN_DIR");
            snprintf(cache[i].path, sizeof(cache[i].path), "%s/%s", d && *d ? d : TG_PATH_RUN "/pcdisplay", name);
            cache[i].name = name;
            return cache[i].path;
        }
    }
    return name;
}

void vlog(const char *fmt, ...) {
    char buf[512];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    pthread_mutex_lock(&g_log_mu);
    fprintf(stderr, "[tinkerglass] %s\n", buf);
    if (g_log) {
        fprintf(g_log, "%llu %s\n", (unsigned long long)(now_us() / 1000), buf);
        fflush(g_log);
        /* a long session must not fill /data: past the cap the log moves to .1 (dropping the
         * previous session's), as tgd's tinkerglass.log does */
        if (ftell(g_log) > BRIDGE_LOG_MAX) {
            char prev[300];
            snprintf(prev, sizeof(prev), "%s.1", opt_log);
            fclose(g_log);
            rename(opt_log, prev);
            g_log = fopen(opt_log, "w");
        }
    }
    pthread_mutex_unlock(&g_log_mu);
    send_log_to_client(buf);
}

/* ---- client socket ------------------------------------------------------- */
static int g_cfd = -1;
static int g_ls = -1;
static int g_cfd_stream;            /* the client is a link stream: writes and reads have deadlines */
static pthread_mutex_t g_tx_mu = PTHREAD_MUTEX_INITIALIZER;

static int write_all(int fd, const void *p, size_t n) {
    const uint8_t *b = p;
    while (n) {
        ssize_t w = send(fd, b, n, MSG_NOSIGNAL);
        if (w < 0) { if (errno == EINTR) continue; return -1; }
        b += w; n -= (size_t)w;
    }
    return 0;
}

/* A PC that stops reading fills core.link's side: the bridge gives up on it instead of stalling. */
static int write_stream_all(int fd, const void *p, size_t n) {
    const uint8_t *b = p;
    uint64_t deadline = now_us() + 500000;
    while (n) {
        if (g_exit) { errno = ECANCELED; return -1; }
        ssize_t written = send(fd, b, n, MSG_NOSIGNAL | MSG_DONTWAIT);
        if (written > 0) {
            b += written;
            n -= (size_t)written;
            continue;
        }
        if (written < 0 && errno == EINTR) continue;
        if (written < 0 && errno != EAGAIN && errno != EWOULDBLOCK) return -1;

        uint64_t current_time = now_us();
        if (current_time >= deadline) { errno = ETIMEDOUT; return -1; }
        struct pollfd pfd = { .fd = fd, .events = POLLOUT };
        int timeout_ms = (int)((deadline - current_time + 999) / 1000);
        int ready;
        do { ready = poll(&pfd, 1, timeout_ms); }
        while (ready < 0 && errno == EINTR && !g_exit);
        if (ready == 0) { errno = ETIMEDOUT; return -1; }
        if (ready < 0) return -1;
        if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) { errno = EPIPE; return -1; }
    }
    return 0;
}

static int write_client_all(int fd, const void *p, size_t n) {
    return g_cfd_stream ? write_stream_all(fd, p, n) : write_all(fd, p, n);
}

static int read_all(int fd, void *p, size_t n) {
    uint8_t *b = p;
    while (n) {
        ssize_t r = recv(fd, b, n, 0);
        if (r == 0) return -1;
        if (r < 0) { if (errno == EINTR && !g_exit) continue; return -1; }
        b += r; n -= (size_t)r;
    }
    return 0;
}

/* The PC pings every second: one that sends nothing for 5 s is gone. */
static int read_all_stream(int fd, void *p, size_t n) {
    size_t requested = n;
    uint8_t *b = p;
    uint64_t deadline = now_us() + 5000000;
    while (n) {
        uint64_t now = now_us();
        if (now >= deadline) {
            vlog("stream: protocol read timed out (requested=%zu remaining=%zu)", requested, n);
            return -1;
        }
        int timeout_ms = (int)((deadline - now + 999) / 1000);
        struct pollfd pfd = { .fd = fd, .events = POLLIN };
        int ready;
        do { ready = poll(&pfd, 1, timeout_ms); } while (ready < 0 && errno == EINTR && !g_exit);
        if (ready <= 0) {
            vlog("stream: protocol read %s (requested=%zu remaining=%zu)",
                 ready == 0 ? "timed out" : strerror(errno), requested, n);
            return -1;
        }
        if (!(pfd.revents & POLLIN)) {
            vlog("stream: protocol socket closed (revents=0x%x requested=%zu remaining=%zu)",
                 pfd.revents, requested, n);
            return -1;
        }
        ssize_t r = recv(fd, b, n, 0);
        if (r < 0 && errno == EINTR && !g_exit) continue;
        if (r <= 0) {
            vlog("stream: protocol socket %s (requested=%zu remaining=%zu)",
                 r == 0 ? "EOF" : strerror(errno), requested, n);
            return -1;
        }
        b += r;
        n -= (size_t)r;
    }
    return 0;
}

static void tx(const eyepiece_rpc_v1_Envelope *message) {
    pthread_mutex_lock(&g_tx_mu);
    if (g_cfd >= 0) {
        uint8_t packet[1100];
        size_t packet_len;
        if (ep_wire_encode(message, packet, sizeof(packet), &packet_len) < 0) {
            fprintf(stderr, "[tinkerglass] cannot encode bridge protobuf type %u\n", message->which_message);
            shutdown(g_cfd, SHUT_RDWR);
        } else {
            uint32_t length = htonl((uint32_t)packet_len);
            if (write_client_all(g_cfd, &length, sizeof(length)) < 0 ||
                write_client_all(g_cfd, packet, packet_len) < 0) {
                shutdown(g_cfd, SHUT_RDWR);   /* reader notices and cleans up */
            }
        }
    }
    pthread_mutex_unlock(&g_tx_mu);
}

static __thread int t_in_log;
static void send_log_to_client(const char *s) {
    if (t_in_log) return;
    t_in_log = 1;
    ep_bytes_t line = { (const uint8_t *)s, strlen(s) };
    eyepiece_rpc_v1_Envelope message = eyepiece_rpc_v1_Envelope_init_zero;
    message.which_message = eyepiece_rpc_v1_Envelope_log_tag;
    ep_wire_set_bytes(&message.message.log.line, &line);
    tx(&message);
    t_in_log = 0;
}

/* ---- head pose ----------------------------------------------------------- */
static pthread_mutex_t g_pose_mu = PTHREAD_MUTEX_INITIALIZER;
static float g_yaw0;
static int g_recenter = 1;      /* first sample defines "straight ahead" */
static uint32_t g_pose_count;
static uint8_t g_ht_flags;

/* MCU head attitude (helper process, 100 Hz).  Pitch/roll are gravity-
 * referenced and kept; yaw is arbitrary and drifts → recenter yaw only.   */
static void on_pose(float yaw, float pitch, float roll) {
    pthread_mutex_lock(&g_pose_mu);
    if (g_recenter) { g_yaw0 = yaw; g_recenter = 0; }
    float y = yaw - g_yaw0;
    g_pose_count++;
    pthread_mutex_unlock(&g_pose_mu);
    while (y > 180.f) y -= 360.f;
    while (y < -180.f) y += 360.f;
    g_ht_flags |= 1;
    eyepiece_rpc_v1_Envelope message = eyepiece_rpc_v1_Envelope_init_zero;
    message.which_message = eyepiece_rpc_v1_Envelope_pose_tag;
    message.message.pose = (eyepiece_rpc_v1_Pose){
        .device_us = now_us(), .yaw = y, .pitch = pitch, .roll = roll,
        .active = true, .source = eyepiece_rpc_v1_PoseSource_POSE_SOURCE_MCU
    };
    tx(&message);
}

static void *pose_thread(void *arg) {
    (void)arg;
    while (!g_exit) usleep(4000);
    /* signals may land on any thread: make sure accept()/recv() wake up   */
    if (g_ls >= 0) shutdown(g_ls, SHUT_RDWR);
    pthread_mutex_lock(&g_tx_mu);
    if (g_cfd >= 0) shutdown(g_cfd, SHUT_RDWR);
    pthread_mutex_unlock(&g_tx_mu);
    return NULL;
}

/* ---- Back key (optional, for menu launches) ------------------------------ */
/* Open the input device whose name is `want` (event numbers depend on probe
 * order and on dji_glasses creating omc_keys as uinput); fallback path if no
 * name matches. */
static int open_input(const char *want, const char *fallback) {
    char path[32], name[64];
    for (int n = 0; n < 10; n++) {
        snprintf(path, sizeof(path), "/dev/input/event%d", n);
        int fd = open(path, O_RDONLY | O_CLOEXEC);
        if (fd < 0) continue;
        if (ioctl(fd, EVIOCGNAME(sizeof(name)), name) > 0) {
            name[sizeof(name) - 1] = 0;
            if (strcmp(name, want) == 0) return fd;
        }
        close(fd);
    }
    return open(fallback, O_RDONLY | O_CLOEXEC);
}

/* The bridge's own buttons, read next to the UI (core.display keeps them from the UI: all of
 * them while the GUI is hidden, only the lease's keys while it shows and is not busy):
 *  - OK recenters head tracking while the PC has it on;
 *  - Back (-b, menu launches): a click (< 1.5 s) or a long hold exits. Nothing counts in the
 *    first 2 s: a stray Back event was seen once right after a dji_glasses restart.
 * While the GUI shows and is busy (its menu, a panel, a dialog) the buttons are the UI's. */
static int ui_busy_now(void);
static int g_ht_on;             /* the PC has head tracking on: OK recenters */
static volatile int g_gui_alpha;

static void *key_thread(void *arg) {
    (void)arg;
    struct { long sec, usec; uint16_t type, code; int32_t value; } ev;
    struct pollfd pf[2] = {
        { .fd = open_input("gpio_keys", "/dev/input/event0"), .events = POLLIN },
        { .fd = open_input("omc_keys",  "/dev/input/event3"), .events = POLLIN },
    };
    if (pf[0].fd < 0) { vlog("keys: cannot open gpio_keys: %s", strerror(errno)); return NULL; }
    vlog("keys: reading the buttons (gpio_keys%s)", pf[1].fd >= 0 ? " + omc_keys" : "");
    uint64_t t_start = now_us(), t_down = 0;
    while (!g_exit) {
        int r = poll(pf, pf[1].fd >= 0 ? 2 : 1, 100);
        if (r < 0 && errno != EINTR) break;
        uint64_t t = now_us();
        if (t_down && t - t_down >= 1500000) {      /* long hold, no release needed */
            vlog("Back held → exiting");
            g_exit = 1;
            break;
        }
        if (r <= 0) continue;
        if (pf[1].fd >= 0 && (pf[1].revents & POLLIN))
            (void)!read(pf[1].fd, &ev, sizeof(ev));   /* 5D directions: not the bridge's */
        if (!(pf[0].revents & POLLIN)) continue;
        if (read(pf[0].fd, &ev, sizeof(ev)) != (ssize_t)sizeof(ev)) break;
        if (ev.type != EV_KEY || (ev.code != KEY_BACK && ev.code != KEY_ENTER)) continue;
        if (g_gui_alpha && ui_busy_now()) { t_down = 0; continue; }   /* the UI's menu has them */
        if (ev.code == KEY_ENTER) {
            if (ev.value == 1 && g_ht_on) {
                pthread_mutex_lock(&g_pose_mu); g_recenter = 1; pthread_mutex_unlock(&g_pose_mu);
                vlog("OK -> recenter");
            }
            continue;
        }
        if (!opt_back) continue;
        vlog("back: key %s at +%.2f s", ev.value ? "down" : "up", (t - t_start) / 1e6);
        if (t - t_start < 2000000) { t_down = 0; continue; }
        if (ev.value == 1) { t_down = t; continue; }
        if (ev.value == 0 && t_down) {
            vlog("Back clicked → exiting");
            g_exit = 1;               /* pose_thread wakes accept()/recv() */
        }
        t_down = 0;
    }
    for (int i = 0; i < 2; i++) if (pf[i].fd >= 0) close(pf[i].fd);
    return NULL;
}

/* ---- decode queue -------------------------------------------------------- */
#define QCAP 16
typedef struct { uint8_t *buf; const uint8_t *data; uint32_t len; uint64_t pts, t_recv; uint8_t codec, key; } au_t;
static au_t g_q[QCAP];
static int g_qh, g_qt, g_qn;
static pthread_mutex_t g_q_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t  g_q_cv = PTHREAD_COND_INITIALIZER;
static uint32_t g_dropped;
static int g_need_key = 1;

static void q_clear_locked(void) {
    while (g_qn) { free(g_q[g_qh].buf); g_qh = (g_qh + 1) % QCAP; g_qn--; g_dropped++; }
}

static void q_resync_locked(void) {
    q_clear_locked();
    g_need_key = 1;
}

static void q_push(au_t a) {
    pthread_mutex_lock(&g_q_mu);
    if (g_need_key && !a.key) { g_dropped++; free(a.buf); pthread_mutex_unlock(&g_q_mu); return; }
    g_need_key = 0;
    /* a keyframe makes everything queued before it irrelevant: if we are
     * lagging, skip ahead instead of letting latency accumulate            */
    if (a.key && g_qn > 1) q_clear_locked();
    if (g_qn == QCAP) {               /* hopelessly behind: resync on IDR  */
        q_resync_locked();
        free(a.buf); g_dropped++;
        pthread_mutex_unlock(&g_q_mu);
        vlog("decode queue overflow → waiting for next keyframe");
        return;
    }
    g_q[g_qt] = a; g_qt = (g_qt + 1) % QCAP; g_qn++;
    pthread_cond_signal(&g_q_cv);
    pthread_mutex_unlock(&g_q_mu);
}

/* The one stream description: the last Configure the decoder thread applied. It outlives
 * connections: a VIDEO0 decoder is never reopened in a process, so the next client must
 * match it (the waiting screen is such a decoder). */
static eyepiece_rpc_v1_Configure g_config;
static int g_configured;                   /* g_config is valid */
static int g_pane_active;                  /* g_config selects the GFX1 overlay */
static uint8_t g_pane_alpha = 255, g_pane_alpha_request;
static int g_pane_alpha_pending, g_pane_alpha_result;
static eyepiece_rpc_v1_Configure g_config_request;
static int g_config_pending, g_config_result;

/* ---- hardware decode: frames arrive on a decoder callback thread -------- */
#define TRING 64
static struct { uint64_t pts, t_recv, t_sub; } g_tring[TRING];
static unsigned g_tring_i;

static void hw_output_error(void *user) {
    (void)user;
    g_exit = 1;
    pthread_mutex_lock(&g_tx_mu);
    if (g_cfd >= 0) shutdown(g_cfd, SHUT_RDWR);
    pthread_mutex_unlock(&g_tx_mu);
}

static void hw_frame(void *user, const yuv_img_t *img, uint64_t pts, uint32_t converted_us) {
    (void)user; (void)img;
    uint64_t t0 = now_us(), t_recv = 0, t_sub = 0;
    pthread_mutex_lock(&g_q_mu);
    for (unsigned i = 0; i < TRING; i++)
        if (g_tring[i].pts == pts) { t_recv = g_tring[i].t_recv; t_sub = g_tring[i].t_sub; break; }
    uint32_t depth = (uint32_t)g_qn, dropped = g_dropped;
    pthread_mutex_unlock(&g_q_mu);
    uint64_t t1 = now_us();
    uint64_t elapsed = t_sub && t0 >= t_sub ? t0 - t_sub : 0;
    eyepiece_rpc_v1_Envelope message = eyepiece_rpc_v1_Envelope_init_zero;
    message.which_message = eyepiece_rpc_v1_Envelope_frame_tag;
    message.message.frame = (eyepiece_rpc_v1_Frame){
        pts, t_recv, t1, (uint32_t)(elapsed > converted_us ? elapsed - converted_us : 0),
        converted_us + (uint32_t)(t1 - t0), depth, dropped
    };
    tx(&message);
}

static int hw_skip_output(void *user) {
    (void)user;
    pthread_mutex_lock(&g_q_mu);
    int skip = g_qn > 2;
    pthread_mutex_unlock(&g_q_mu);
    return skip;
}

static hwdec_t *open_decoder(const eyepiece_rpc_v1_Configure *config) {
    uint32_t width, height;
    if (ep_config_frame_size(config, (uint16_t)opt_fb_w, (uint16_t)opt_fb_h, &width, &height)) return NULL;
    if (!config->has_pane) {
        opt_hw_tune.stereo = config->layout == eyepiece_rpc_v1_StreamLayout_LAYOUT_SBS &&
                             opt_hw_tune.direct_vops ? 1901 : 0;
        return hwdec_open(config->codec, (int)width, (int)height, opt_hw_frames, opt_hw_sync,
                          &opt_hw_tune, hw_frame, NULL);
    }
    const eyepiece_rpc_v1_Pane *pane = &config->pane;
    hwdec_tune_t tune = opt_hw_tune;
    tune.stereo = 0;
    tune.pane_output = 1;
    tune.pane_opaque = pane->format == eyepiece_rpc_v1_PaneFormat_PANE_OPAQUE_BGRA;
    tune.pane_alpha = g_pane_alpha;
    tune.pane_x = pane->x; tune.pane_y = pane->y;
    tune.pane_w = pane->width; tune.pane_h = pane->height;
    tune.cvt_threads = opt_cvt_threads;
    tune.skip_output = hw_skip_output;
    tune.output_error = hw_output_error;
    int hw_frames = opt_hw_frames;
    if (!opt_hw_frames_set && tune.pane_opaque && config->codec == eyepiece_rpc_v1_Codec_CODEC_H264 &&
        width * height <= 1280u * 720u)
        hw_frames = 20;
    return hwdec_open(config->codec, (int)width, (int)height, hw_frames, opt_hw_sync,
                      &tune, hw_frame, NULL);
}

/* Bring the decoder in line with a new Configure. The decoder thread owns the decoder, so
 * this only runs there. A decoder that does not exist yet is simply opened on the first
 * keyframe after the request; one that exists is moved or torn down here.
 *   READY       the request is now the active configuration
 *   UNSUPPORTED the existing decoder cannot be replaced; it is untouched
 *   FAILED      an existing overlay decoder could not be moved or released; its display
 *               resources stay held until exit, so the bridge ends */
static uint32_t apply_configuration(hwdec_t **hw, eyepiece_rpc_v1_Configure *hw_config,
                                    const eyepiece_rpc_v1_Configure *request) {
    if (g_exit) return EP_CONFIGURE_FAILED;
    if (!*hw || ep_config_equal(request, hw_config)) return EP_CONFIGURE_READY;
    if (!hw_config->has_pane) return EP_CONFIGURE_UNSUPPORTED;   /* VIDEO0 decoders are kept until exit */
    if (ep_config_same_shape(request, hw_config)) {
        if (hwdec_move_overlay(*hw, request->pane.x, request->pane.y) != 0) {
            g_exit = 1;
            return EP_CONFIGURE_FAILED;
        }
        hw_config->pane.x = request->pane.x;
        hw_config->pane.y = request->pane.y;
        return EP_CONFIGURE_READY;
    }
    if (hwdec_reconfigure_close(*hw) != 0) {
        g_exit = 1;
        return EP_CONFIGURE_FAILED;
    }
    *hw = NULL;
    return EP_CONFIGURE_READY;
}

static void close_connection(void) {
    pthread_mutex_lock(&g_tx_mu);
    if (g_cfd >= 0) shutdown(g_cfd, SHUT_RDWR);      /* serve_client cleans up */
    pthread_mutex_unlock(&g_tx_mu);
    pthread_mutex_lock(&g_q_mu);
    q_clear_locked();
    g_need_key = 1;
    pthread_mutex_unlock(&g_q_mu);
}

static void *decode_thread(void *arg) {
    (void)arg;
    hwdec_t *hw = NULL;
    eyepiece_rpc_v1_Configure hw_config = eyepiece_rpc_v1_Configure_init_zero;
    for (;;) {
        pthread_mutex_lock(&g_q_mu);
        while (!g_qn && !g_config_pending && !g_pane_alpha_pending && !g_exit)
            pthread_cond_wait(&g_q_cv, &g_q_mu);
        if (g_pane_alpha_pending) {
            uint8_t alpha = g_pane_alpha_request;
            pthread_mutex_unlock(&g_q_mu);
            int failed = g_exit || (hw && hwdec_set_overlay_alpha(hw, alpha) != 0);
            pthread_mutex_lock(&g_q_mu);
            if (!failed) g_pane_alpha = alpha;
            g_pane_alpha_result = failed ? -1 : 0;
            g_pane_alpha_pending = 0;
            pthread_cond_broadcast(&g_q_cv);
            pthread_mutex_unlock(&g_q_mu);
            continue;
        }
        if (g_config_pending) {
            eyepiece_rpc_v1_Configure request = g_config_request;
            pthread_mutex_unlock(&g_q_mu);
            uint32_t status = apply_configuration(&hw, &hw_config, &request);
            pthread_mutex_lock(&g_q_mu);
            if (status == EP_CONFIGURE_READY) {
                g_config = request;
                g_configured = 1;
                g_pane_active = request.has_pane;
                q_resync_locked();           /* old video is meaningless; wait for a keyframe */
            }
            g_config_result = (int)status;
            g_config_pending = 0;
            pthread_cond_broadcast(&g_q_cv);
            pthread_mutex_unlock(&g_q_mu);
            continue;
        }
        if (g_exit) { pthread_mutex_unlock(&g_q_mu); break; }
        au_t a = g_q[g_qh]; g_qh = (g_qh + 1) % QCAP; g_qn--;
        uint32_t depth = (uint32_t)g_qn;
        uint32_t dropped = g_dropped;
        eyepiece_rpc_v1_Configure config = g_config;
        int configured = g_configured;
        pthread_mutex_unlock(&g_q_mu);

        if (!configured || a.codec != config.codec) {   /* stale video from before a Configure */
            free(a.buf);
            continue;
        }
        if (opt_null_dec) {           /* plumbing test: "show" every AU */
            eyepiece_rpc_v1_Envelope message = eyepiece_rpc_v1_Envelope_init_zero;
            message.which_message = eyepiece_rpc_v1_Envelope_frame_tag;
            message.message.frame = (eyepiece_rpc_v1_Frame){ a.pts, a.t_recv, now_us(), 0, 0, depth, dropped };
            tx(&message);
            free(a.buf);
            continue;
        }
        if (!hw) {
            if (!a.key) { free(a.buf); continue; }      /* (re)start on an IDR */
            hw = open_decoder(&config);
            if (!hw) {
                /* Nothing was acquired. Close this connection; the next Configure retries. */
                vlog("hwdec: cannot open decoder; closing connection");
                free(a.buf);
                close_connection();
                continue;
            }
            hw_config = config;
        }
        pthread_mutex_lock(&g_q_mu);
        unsigned i = g_tring_i++ % TRING;
        g_tring[i].pts = a.pts; g_tring[i].t_recv = a.t_recv; g_tring[i].t_sub = now_us();
        pthread_mutex_unlock(&g_q_mu);
        if (hwdec_submit(hw, a.data, (int)a.len, a.pts) < 0) {
            pthread_mutex_lock(&g_q_mu);
            q_resync_locked();
            pthread_mutex_unlock(&g_q_mu);
            vlog("decoder submit failed → waiting for next keyframe");
        }
        free(a.buf);
    }
    if (hw && g_pane_active) hwdec_stop_overlay(hw);
    return NULL;
}

/* ---- connection handling -------------------------------------------------- */
/* ---- hiding the GUI ----------------------------------------------------------
 * Video goes to the VIDEO0 plane, which lies below the GUI plane. tinkerglass's
 * core.display (inside dji_glasses, the only process allowed to change the GUI
 * plane) sets the GUI plane to global alpha 0 while we hold flock(LOCK_EX) on
 * run/display/gui_hide, and acknowledges with gui_hidden. The GUI's buffers are never
 * touched and it keeps rendering, so nothing has to be restored or repainted
 * on exit; if we die, the kernel drops the lock and core.display restores the
 * GUI by itself. The waiting screen is a pre-encoded IDR (gen_waiting.sh)
 * decoded onto VIDEO0 like a PC frame. Without core.display's answer there is
 * no video (head tracking only).                                            */
static int g_hide_fd = -1;
static int g_gui_hidden;

/* Lease files, owned by core.display: $TG_RUN_ROOT/display/ (0 the lease, 1 its
 * acknowledgement, 2 "the UI is busy") */
static const char *hide_path(int which) {
    static char p[3][256];
    if (!p[0][0]) {
        const char *root = getenv("TG_RUN_ROOT");
        if (!root || !*root) root = TG_PATH_RUN;
        snprintf(p[0], sizeof p[0], "%s/%s", root, TG_FILE_GUI_HIDE);
        snprintf(p[1], sizeof p[1], "%s/%s", root, TG_FILE_GUI_HIDDEN);
        snprintf(p[2], sizeof p[2], "%s/%s", root, TG_FILE_UI_BUSY);
    }
    return p[which];
}

static int ui_busy_now(void) { return access(hide_path(2), F_OK) == 0; }

/* The lease line: GUI alpha and the keys the bridge takes from a shown UI. Always the same
 * length, rewritten in place, so core.display never reads a short or empty line. */
static void lease_write(int fd) {
    char keys[16] = "", b[64];
    if (g_ht_on) snprintf(keys, sizeof keys, "%d", KEY_ENTER);
    if (opt_back) snprintf(keys + strlen(keys), sizeof keys - strlen(keys), "%s%d", keys[0] ? "," : "", KEY_BACK);
    int n = snprintf(b, sizeof b, "%d alpha=%d keys=%s", (int)getpid(), g_gui_alpha, keys);
    memset(b + n, ' ', sizeof b - 1 - (size_t)n);
    b[sizeof b - 1] = '\n';
    (void)!pwrite(fd, b, sizeof b, 0);
}

/* core.display removes a lease file nobody holds. Right after the previous holder (the bridge
 * this one replaced) let go, it may do that between our open and our lock: we would hold a lock
 * on a file nobody sees, the GUI would stay and we'd run without video. So the lock counts only
 * while the path still names the locked file; otherwise open it again. */
static int lock_lease_file(const char *path) {
    for (int tries = 0; tries < 10; tries++) {
        int fd = open(path, O_RDWR | O_CREAT | O_CLOEXEC, 0666);
        if (fd < 0) return -1;
        if (flock(fd, LOCK_EX) < 0) { close(fd); return -1; }
        struct stat locked, named;
        if (fstat(fd, &locked) == 0 && stat(path, &named) == 0 &&
            locked.st_dev == named.st_dev && locked.st_ino == named.st_ino) return fd;
        close(fd);
    }
    return -1;
}

static int gui_hide_begin(void) {
    int fd = lock_lease_file(hide_path(0));
    if (fd < 0) return -1;
    if (ftruncate(fd, 0) == 0) lease_write(fd);
    for (int i = 0; i < 50; i++) {                       /* core.display polls every 20 ms */
        if (access(hide_path(1), F_OK) == 0) { g_hide_fd = fd; return 0; }
        usleep(20000);
    }
    unlink(hide_path(0));
    close(fd);
    return -1;
}

/* Show the GUI at `alpha` (0 hides it) and wait for core.display to apply it. */
static int gui_alpha_set(int alpha) {
    if (g_hide_fd < 0) return -1;
    g_gui_alpha = alpha;
    lease_write(g_hide_fd);
    char want[16], got[16];
    int n = snprintf(want, sizeof want, "alpha=%d\n", alpha);
    for (int i = 0; i < 50; i++) {
        int fd = open(hide_path(1), O_RDONLY | O_CLOEXEC);
        ssize_t r = fd >= 0 ? read(fd, got, sizeof got) : -1;
        if (fd >= 0) close(fd);
        if (r == n && memcmp(got, want, (size_t)n) == 0) return 0;
        usleep(20000);
    }
    return -1;
}

static void gui_hide_end(void) {
    if (g_hide_fd < 0) return;
    unlink(hide_path(0));
    close(g_hide_fd);
    g_hide_fd = -1;
    for (int i = 0; i < 25 && access(hide_path(1), F_OK) == 0; i++) usleep(20000);
}

/* ---- on-screen status ----------------------------------------------------- */
/* A menu-launched bridge shows a waiting screen while no PC is connected: a pre-encoded IDR
 * (gen_waiting.sh) decoded onto VIDEO0 like a PC frame. That opens the one VIDEO0 decoder
 * of this process, so the next client has to ask for the same stream (mono H.264, panel
 * size); a bridge started for a PC session (-1) shows nothing until the PC's first frame. */
static void show_waiting(void) {
    if (!opt_video || !g_gui_hidden || opt_null_dec) return;
    pthread_mutex_lock(&g_q_mu);
    int free_to_set = !g_configured || (!g_config.has_pane &&
        g_config.layout == eyepiece_rpc_v1_StreamLayout_LAYOUT_MONO &&
        g_config.codec == eyepiece_rpc_v1_Codec_CODEC_H264);
    if (free_to_set) {                       /* else a stereo decoder is open: the last frame stays */
        memset(&g_config, 0, sizeof(g_config));
        g_configured = 1;
    }
    pthread_mutex_unlock(&g_q_mu);
    if (!free_to_set) return;
    const unsigned char *d = opt_back ? waiting_h264_back1 : waiting_h264_back0;
    unsigned len = opt_back ? waiting_h264_back1_len : waiting_h264_back0_len;
    uint8_t *b = malloc(len);
    if (!b) return;
    memcpy(b, d, len);
    au_t a = { b, b, len, 0, now_us(), (uint8_t)eyepiece_rpc_v1_Codec_CODEC_H264, 1 };
    q_push(a);
}

static int pane_active_now(void) {
    pthread_mutex_lock(&g_q_mu);
    int active = g_pane_active;
    pthread_mutex_unlock(&g_q_mu);
    return active;
}

/* Validate a Configure, take what a new GFX1 session needs, and have the decoder thread
 * apply it. Anything but READY or FAILED leaves the active stream as it was. */
static uint32_t configure(const eyepiece_rpc_v1_Configure *request, int pane_supported) {
    if (!ep_config_valid(request, (uint16_t)opt_fb_w, (uint16_t)opt_fb_h)) return EP_CONFIGURE_INVALID;
    if (!opt_video || (request->has_pane && !pane_supported)) return EP_CONFIGURE_UNSUPPORTED;
    if (!request->has_pane && request->layout == eyepiece_rpc_v1_StreamLayout_LAYOUT_SBS &&
        !(opt_video && opt_hw_tune.direct_vops))
        return EP_CONFIGURE_UNSUPPORTED;

    int first_pane = request->has_pane && !pane_active_now();
    if (first_pane && !opt_null_dec && stop_arhome_for_gfx1() < 0) {
        vlog("cannot prepare GFX1");
        restore_arhome();
        return EP_CONFIGURE_UNSUPPORTED;
    }
    pthread_mutex_lock(&g_q_mu);
    uint32_t status;
    if (g_exit) {
        status = EP_CONFIGURE_FAILED;
    } else {
        g_config_request = *request;
        g_config_pending = 1;
        pthread_cond_signal(&g_q_cv);
        while (g_config_pending) pthread_cond_wait(&g_q_cv, &g_q_mu);
        status = (uint32_t)g_config_result;
    }
    int pane_active = g_pane_active;
    pthread_mutex_unlock(&g_q_mu);
    if (first_pane && !pane_active && status != EP_CONFIGURE_FAILED && !opt_null_dec) restore_arhome();
    return status;
}

/* Home's PC Display row (mod.json home, tg_status.h): Ready while the bridge waits, Serving while a PC is connected */
static void status_write(int serving) {
    char text[192];
    int n = tg_status_self(text, sizeof text);
    if (n < 0 || (size_t)n >= sizeof text) return;
    snprintf(text + n, sizeof text - n, "tone=%s\nvalue=%s\nshort=%s\nglyph=display\n",
             serving ? "green" : "blue", serving ? "Serving a PC" : "Ready, no PC connected", serving ? "PC" : "Ready");
    if (tg_status_store(tmp_path(TG_HOME_STATUS), text) < 0) vlog("cannot write the status: %s", strerror(errno));
}

static void serve_client(int fd, int stream) {
    int one = 1;
    if (!stream) setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    pthread_mutex_lock(&g_tx_mu);
    g_cfd = fd;
    g_cfd_stream = stream;
    pthread_mutex_unlock(&g_tx_mu);
    pthread_mutex_lock(&g_q_mu);
    g_need_key = 1;
    pthread_mutex_unlock(&g_q_mu);

    /* GFX1 panes need the bridge to end with its client: a decoder on the video plane cannot
     * be reopened in a process, and the pane's display resources are released at exit */
    int pane_supported = opt_once && opt_video &&
                         (opt_direct == 1 || opt_null_dec) &&
                         opt_fb_w == 1920 && opt_fb_h == 1080 &&
                         !getenv("TG_STEREO");
    /* Stereo only while the VIDEO0 decoder can still become (or already is) side by side: a
     * menu-launched bridge has opened it mono for the waiting screen, and it is never reopened. */
    pthread_mutex_lock(&g_q_mu);
    int stereo = opt_video && opt_hw_tune.direct_vops &&
                 (!g_configured || (!g_config.has_pane && g_config.layout == eyepiece_rpc_v1_StreamLayout_LAYOUT_SBS));
    pthread_mutex_unlock(&g_q_mu);
    /* GUI alpha through core.display's lease; nothing is kept across connections */
    uint32_t caps = (stereo ? eyepiece_rpc_v1_BridgeCapability_CAPABILITY_STEREO : 0) |
                    (pane_supported ? eyepiece_rpc_v1_BridgeCapability_CAPABILITY_PANE_BGRA |
                                      eyepiece_rpc_v1_BridgeCapability_CAPABILITY_PANE_OPAQUE_BGRA |
                                      eyepiece_rpc_v1_BridgeCapability_CAPABILITY_PANE_ALPHA |
                                      eyepiece_rpc_v1_BridgeCapability_CAPABILITY_RECONFIG : 0) |
                    (g_gui_hidden ? eyepiece_rpc_v1_BridgeCapability_CAPABILITY_GUI_ALPHA : 0);
    eyepiece_rpc_v1_Envelope info = eyepiece_rpc_v1_Envelope_init_zero;
    info.which_message = eyepiece_rpc_v1_Envelope_info_tag;
    info.message.info = (eyepiece_rpc_v1_Info){ EP_VERSION, (uint16_t)opt_fb_w, (uint16_t)opt_fb_h,
                       (uint8_t)(opt_video && !opt_null_dec ? 2 : 0), g_ht_flags, caps };
    tx(&info);
    vlog("client connected");
    status_write(1);

    uint64_t frames = 0, bytes = 0, t_stat = now_us();
    int configured = 0;              /* this connection has an acknowledged Configure */
    while (!g_exit) {
        uint32_t length_be;
        int read_result = stream ? read_all_stream(fd, &length_be, sizeof(length_be)) : read_all(fd, &length_be, sizeof(length_be));
        if (read_result < 0) break;
        uint32_t length = ntohl(length_be);
        if (!length || length > EP_MAX_PAYLOAD) {
            vlog("protocol error (protobuf length %u; incompatible client?) → dropping client", length);
            break;
        }
        uint8_t *p = malloc(length);
        if (!p) { vlog("protocol: cannot allocate message buffer"); break; }
        read_result = stream ? read_all_stream(fd, p, length) : read_all(fd, p, length);
        if (read_result < 0) { free(p); break; }
        eyepiece_rpc_v1_Envelope h;
        ep_bytes_t video, id;
        if (ep_wire_decode(p, length, &h, &video, &id) < 0) {
            vlog("protocol: invalid protobuf message");
            free(p);
            break;
        }
        switch (h.which_message) {
        case eyepiece_rpc_v1_Envelope_video_tag: {
            if (!video.length || !opt_video) break;
            pthread_mutex_lock(&g_q_mu);
            int matches = configured && g_configured && h.message.video.codec == g_config.codec;
            pthread_mutex_unlock(&g_q_mu);
            if (!matches) {
                vlog("protocol: video without a matching acknowledged Configure");
                shutdown(fd, SHUT_RDWR);
                break;
            }
            uint32_t n = (uint32_t)video.length;
            au_t a = { p, video.data, n, h.message.video.pts_us, now_us(), h.message.video.codec, h.message.video.key };
            q_push(a);
            frames++; bytes += n;
            p = NULL;
            break;
        }
        case eyepiece_rpc_v1_Envelope_configure_tag: {
            eyepiece_rpc_v1_Configure request = h.message.configure;
            eyepiece_rpc_v1_Envelope reply = eyepiece_rpc_v1_Envelope_init_zero;
            reply.which_message = eyepiece_rpc_v1_Envelope_configure_ack_tag;
            ep_wire_set_bytes(&reply.id, &id);
            uint32_t status = configure(&request, pane_supported);
            reply.message.configure_ack.status = status;
            tx(&reply);
            if (status == EP_CONFIGURE_READY) {
                configured = 1;
                uint32_t width = 0, height = 0;
                ep_config_frame_size(&request, (uint16_t)opt_fb_w, (uint16_t)opt_fb_h, &width, &height);
                vlog("configure: %ux%u %s%s", width, height,
                     request.codec == eyepiece_rpc_v1_Codec_CODEC_HEVC ? "HEVC" : "H264",
                     request.has_pane ? (request.pane.format == eyepiece_rpc_v1_PaneFormat_PANE_BGRA ?
                                         " packed-alpha pane" : " opaque pane") :
                                        (request.layout == eyepiece_rpc_v1_StreamLayout_LAYOUT_SBS ? " stereo" : ""));
            } else if (status == EP_CONFIGURE_FAILED) {
                vlog("configuration failed; closing connection");
                configured = 0;
                shutdown(fd, SHUT_RDWR);
            } else {
                vlog("configuration rejected (status %u); keeping the active stream", status);
            }
            break;
        }
        case eyepiece_rpc_v1_Envelope_gui_alpha_tag: {
            uint32_t alpha = h.message.gui_alpha.alpha;
            eyepiece_rpc_v1_Envelope reply = eyepiece_rpc_v1_Envelope_init_zero;
            reply.which_message = eyepiece_rpc_v1_Envelope_gui_alpha_ack_tag;
            ep_wire_set_bytes(&reply.id, &id);
            uint32_t status = alpha > UINT8_MAX ? 1 : !g_gui_hidden || gui_alpha_set((int)alpha) < 0 ? 2 : 0;
            reply.message.gui_alpha_ack.status = status;
            if (status) vlog("GUI opacity request rejected (status %u)", status);
            else vlog("GUI at alpha %u", alpha);
            tx(&reply);
            break;
        }
        case eyepiece_rpc_v1_Envelope_pane_alpha_tag: {
            eyepiece_rpc_v1_PaneAlpha request = h.message.pane_alpha;
            eyepiece_rpc_v1_Envelope reply = eyepiece_rpc_v1_Envelope_init_zero;
            reply.which_message = eyepiece_rpc_v1_Envelope_pane_alpha_ack_tag;
            ep_wire_set_bytes(&reply.id, &id);
            eyepiece_rpc_v1_Acknowledgement *ack = &reply.message.pane_alpha_ack;
            if (request.alpha > UINT8_MAX) {
                ack->status = 1;
            } else if (!pane_supported || !configured || !pane_active_now()) {
                ack->status = 2;
            } else {
                pthread_mutex_lock(&g_q_mu);
                if (g_exit) {
                    ack->status = 2;
                } else {
                    g_pane_alpha_request = (uint8_t)request.alpha;
                    g_pane_alpha_pending = 1;
                    pthread_cond_signal(&g_q_cv);
                    while (g_pane_alpha_pending) pthread_cond_wait(&g_q_cv, &g_q_mu);
                    ack->status = g_pane_alpha_result ? 2 : 0;
                }
                pthread_mutex_unlock(&g_q_mu);
            }
            if (ack->status) vlog("pane opacity request rejected (status %u)", ack->status);
            tx(&reply);
            break;
        }
        case eyepiece_rpc_v1_Envelope_ping_tag: {
            eyepiece_rpc_v1_Envelope reply = eyepiece_rpc_v1_Envelope_init_zero;
            reply.which_message = eyepiece_rpc_v1_Envelope_pong_tag;
            reply.message.pong = (eyepiece_rpc_v1_Pong){ h.message.ping.pc_us, now_us() };
            tx(&reply);
            break;
        }
        case eyepiece_rpc_v1_Envelope_control_tag:
            if (h.message.control.operation == eyepiece_rpc_v1_ControlOperation_CONTROL_RECENTER) {
                pthread_mutex_lock(&g_pose_mu); g_recenter = 1; pthread_mutex_unlock(&g_pose_mu);
                vlog("recenter requested");
            } else if (h.message.control.operation == eyepiece_rpc_v1_ControlOperation_CONTROL_HEADTRACK) {
                vlog("head tracking %s requested", h.message.control.enabled ? "on" : "off");
                if (h.message.control.enabled) { pthread_mutex_lock(&g_pose_mu); g_recenter = 1; pthread_mutex_unlock(&g_pose_mu); }
                if (opt_headtrack) headtrack_enable(h.message.control.enabled != 0);
                g_ht_on = opt_headtrack && h.message.control.enabled;
                if (g_hide_fd >= 0) lease_write(g_hide_fd);   /* OK is ours only while it recenters */
            } else if (h.message.control.operation == eyepiece_rpc_v1_ControlOperation_CONTROL_QUIT) {
                vlog("quit requested by PC");
                g_exit = 1;
            } else {
                vlog("protocol: ignoring unknown control operation %u", h.message.control.operation);
            }
            break;
        default:
            vlog("protocol: ignoring unknown message type %u", h.which_message);
            break;
        }
        free(p);
        uint64_t t = now_us();
        if (t - t_stat > 5000000) {
            pthread_mutex_lock(&g_q_mu);
            uint32_t dropped = g_dropped;
            pthread_mutex_unlock(&g_q_mu);
            vlog("rx %.1f fps, %.2f Mbit/s, dropped %u, pose samples %u",
                 frames * 1e6 / (double)(t - t_stat), bytes * 8.0 / (double)(t - t_stat),
                 dropped, g_pose_count);
            frames = bytes = 0; t_stat = t;
        }
    }
    pthread_mutex_lock(&g_tx_mu);
    g_cfd = -1;
    g_cfd_stream = 0;
    pthread_mutex_unlock(&g_tx_mu);
    close(fd);
    if (opt_headtrack) headtrack_enable(0);   /* only while a PC asks for it */
    g_ht_on = 0;                              /* nothing of a connection outlives it */
    if (g_gui_alpha) gui_alpha_set(0);
    else if (g_hide_fd >= 0) lease_write(g_hide_fd);
    pthread_mutex_lock(&g_q_mu);
    q_clear_locked();
    pthread_mutex_unlock(&g_q_mu);
    vlog("client disconnected");
    if (!g_exit) status_write(0);
    if (!opt_once) show_waiting();       /* menu-launched bridge keeps running */
}

static void on_signal(int sig) { (void)sig; g_exit = 1; }

/* On a crash, hand the display back: without the lease file core.display shows the GUI plane
 * again. Only async-signal-safe calls here.                               */
static char g_flag_path[256];
static char g_ready_path[256];
static void on_crash(int sig) {
    if (g_flag_path[0]) unlink(g_flag_path);
    if (g_ready_path[0]) unlink(g_ready_path);   /* a newer bridge can't have written it yet: it waits for our lock */
    dispout_stereo_off();         /* nor in the 3D timing */
    signal(sig, SIG_DFL);
    raise(sig);
}

static void usage(const char *a0) {
    fprintf(stderr,
        "usage: %s [options]\n"
        "  -p PORT     also listen on TCP 127.0.0.1:PORT (host tests; 0 = any free port). Without it\n"
        "              only the link stream (run/pcdisplay/stream.sock) is served\n"
        "  -A          with -p: listen on all interfaces instead of loopback\n"
        "  -s WxH      panel size the bridge reports (default 1920x1080)\n"
        "  -c N        colour-convert threads for alpha panes (default 4)\n"
        "  -V          no video (head tracking only)\n"
        "  -H          no head tracking\n"
        "  -Z          run the hub's MCU head-attitude stopper, then exit (recovery)\n"
        "  -b          exit on Back key (menu launches)\n"
        "  -1          exit after the first client disconnects, or when none came within %d s\n"
        "              (PC sessions; needed for GFX1 panes)\n"
        "  -F N        decoder frame buffers (default 12)\n"
        "  -S DIR      duss_hal_mem_sync(frame, DIR) before reading frames (default: none)\n"
        "  -O plane[:M] scan-out on the VIDEO0 plane of VOP mask M (1 = vop0, drives both\n"
        "              eyes; 3 = both VOPs; default: plane:1)\n"
        "  -L R,F,V    decoder start-config knobs: no_reorder (default 1), +0x24, +0x2c (default 0)\n"
        "  -N          null decoder (protocol/latency plumbing test, nothing displayed)\n"
        "  -l FILE     log file (default $TG_RUN_DIR/bridge.log; '-' = none)\n",
        a0, FIRST_CLIENT_S);
}

/* One bridge at a time, the newest wins. A second bridge (menu tap while a
 * PC-deployed one runs, or the other way round) used to fail on the busy port
 * and, on its way out, overwrite the log and the running bridge's state. Now the newcomer asks the holder of
 * tinkerglass.lock to shut down cleanly (SIGTERM: stops head tracking, hands the
 * display back), waits for the lock, and only then touches shared state. Its
 * head-tracking subscription at the hub ends with its socket.              */
static int g_took_over = 0;

/* $TG_RUN_DIR/ready: "<pid>" while this bridge serves its clients (core.link waits for it). */
static void ready_write(void) {
    if (g_ready_path[0]) return;
    snprintf(g_ready_path, sizeof g_ready_path, "%s", tmp_path("ready"));
    char b[16];
    int n = snprintf(b, sizeof b, "%d\n", (int)getpid());
    char tmp[300];
    snprintf(tmp, sizeof tmp, "%s.tmp", g_ready_path);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd < 0 || write(fd, b, (size_t)n) != n || close(fd) < 0 || rename(tmp, g_ready_path) < 0) {
        vlog("cannot write %s: %s", g_ready_path, strerror(errno));
        if (fd >= 0) unlink(tmp);
    }
    status_write(0);
}
static void ready_remove(void) {
    if (!g_ready_path[0]) return;
    char b[16] = {0};
    int fd = open(g_ready_path, O_RDONLY | O_CLOEXEC);
    if (fd >= 0) { (void)!read(fd, b, sizeof b - 1); close(fd); }
    if (atoi(b) != (int)getpid()) return;
    unlink(g_ready_path);
    unlink(tmp_path(TG_HOME_STATUS));
}
static int take_over(void) {
    int fd = open(tmp_path("tinkerglass.lock"), O_RDWR | O_CREAT | O_CLOEXEC, 0666);
    if (fd < 0) return 0;                        /* no run dir: nobody else can be running */
    if (flock(fd, LOCK_EX | LOCK_NB) < 0) {
        char b[16] = {0};
        (void)!pread(fd, b, sizeof(b) - 1, 0);
        pid_t old = (pid_t)atoi(b);
        fprintf(stderr, "another bridge (pid %d) is running: asking it to exit\n", (int)old);
        if (old > 1) kill(old, SIGTERM);
        int ok = 0;
        for (int i = 0; i < 50 && !ok; i++) { usleep(100000); ok = flock(fd, LOCK_EX | LOCK_NB) == 0; }
        if (!ok && old > 1) {
            kill(old, SIGKILL);                  /* its hub subscription ends with its socket */
            for (int i = 0; i < 30 && !ok; i++) { usleep(100000); ok = flock(fd, LOCK_EX | LOCK_NB) == 0; }
        }
        if (!ok) { close(fd); return -1; }
        g_took_over = 1;
    }
    char b[16];
    int n = snprintf(b, sizeof(b), "%d\n", (int)getpid());
    if (ftruncate(fd, 0) == 0) (void)!pwrite(fd, b, (size_t)n, 0);
    return 0;                                    /* fd stays open = lock held */
}

int main(int argc, char **argv) {
    int o;
    while ((o = getopt(argc, argv, "p:As:c:VHb1NF:S:L:O:l:Zh")) != -1) {
        switch (o) {
        case 'p': opt_port = atoi(optarg); break;
        case 'A': opt_any_addr = 1; break;
        case 's': if (sscanf(optarg, "%dx%d", &opt_fb_w, &opt_fb_h) != 2) { usage(argv[0]); return 2; } break;
        case 'c': opt_cvt_threads = atoi(optarg); break;
        case 'V': opt_video = 0; break;
        case 'H': opt_headtrack = 0; break;
        case 'b': opt_back = 1; break;
        case '1': opt_once = 1; break;
        case 'N': opt_null_dec = 1; break;
        case 'F': opt_hw_frames = atoi(optarg); opt_hw_frames_set = 1; break;
        case 'O':
            if (strncmp(optarg, "plane", 5) || (optarg[5] && optarg[5] != ':')) {
                fprintf(stderr, "invalid -O value: %s\n", optarg);
                return 2;
            }
            opt_direct = optarg[5] == ':' ? atoi(optarg + 6) : 1;
            if (opt_direct <= 0) { usage(argv[0]); return 2; }
            break;
        case 'S': opt_hw_sync = atoi(optarg); break;
        case 'L': sscanf(optarg, "%d,%d,%d", &opt_hw_tune.no_reorder, &opt_hw_tune.flag24,
                         &opt_hw_tune.val2c); break;
        case 'l': opt_log = optarg; break;
        case 'Z': opt_mcu_stop = 1; break;   /* only run the hub's MCU attitude stopper */
        default: usage(argv[0]); return 2;
        }
    }
    if (opt_mcu_stop) {
        /* manual recovery: stderr only — never touch the running bridge's log
         * file or display. Execs the hub's stopper.                       */
        int rc = headtrack_stop_cli();
        fflush(stderr);
        _exit(rc);   /* skip DJI framework atexit/destructors */
    }
    opt_hw_tune.direct_vops = opt_null_dec ? 0 : opt_direct;
    if (take_over() < 0) {
        fprintf(stderr, "another bridge did not exit; giving up\n");
        _exit(1);
    }
    if (!opt_log) {
        opt_log = tmp_path("bridge.log");
        char prev[300];
        snprintf(prev, sizeof(prev), "%s.1", opt_log);
        rename(opt_log, prev);                   /* keep the previous session's log */
    }
    if (strcmp(opt_log, "-")) g_log = fopen(opt_log, "w");

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_signal;          /* no SA_RESTART: unblock accept/recv */
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    /* respect nohup: started from `adb shell nohup …`, SIGHUP must stay
     * ignored or the bridge dies when the adb shell closes               */
    struct sigaction cur;
    if (sigaction(SIGHUP, NULL, &cur) == 0 && cur.sa_handler != SIG_IGN)
        sigaction(SIGHUP, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);
    signal(SIGSEGV, on_crash);
    signal(SIGBUS, on_crash);
    signal(SIGABRT, on_crash);
    signal(SIGILL, on_crash);

    if (opt_port >= 0) vlog("pcdisplay_bridge (protocol v%d) starting (link stream and TCP port %d, panel %dx%d)", EP_VERSION, opt_port, opt_fb_w, opt_fb_h);
    else vlog("pcdisplay_bridge (protocol v%d) starting (link stream, panel %dx%d)", EP_VERSION, opt_fb_w, opt_fb_h);
    pthread_t th, decode_th;
    int startup_failed = 0, ls = -1, decode_started = 0, r;
    /* Before any thread (the key thread): its forked child must not inherit a lock
     * another thread holds. It only undoes a killed stereo session's 3D timing. */
    if (opt_video && !opt_null_dec) dispout_reset_stale_3d();
    /* The key thread runs before the wait below so that Back cancels a queued launch; it only reads
     * the buttons and takes no display resource. */
    if (opt_back || opt_headtrack) {
        r = pthread_create(&th, NULL, key_thread, NULL);
        if (r != 0) {
            vlog("key thread creation failed: %s", strerror(r));
            startup_failed = 1;
            goto shutdown;
        }
        pthread_detach(th);
    }
    /* The stream socket before the display: a bridge that nobody can reach must not hide the
     * goggles' GUI. Without it only the host tests' TCP listener (-p) serves. */
    int sls = tg_stream_listen("pcdisplay");
    if (sls < 0) {
        vlog("cannot offer the link stream: %s%s", strerror(errno), opt_port < 0 ? "; exiting" : " (TCP only)");
        if (opt_port < 0) { startup_failed = 1; goto shutdown; }
    }
    if (opt_video && !opt_null_dec && !g_exit) {
        if (gui_hide_begin() == 0) {
            g_gui_hidden = 1;
            snprintf(g_flag_path, sizeof(g_flag_path), "%s", hide_path(0));
            vlog("GUI plane hidden by core.display");
        } else {
            vlog("core.display did not hide the GUI (are the mods running?) → head tracking only");
            opt_video = 0;
        }
    }
    if (opt_headtrack && headtrack_start(on_pose) < 0)
        vlog("head tracking unavailable (no client thread)");

    r = pthread_create(&th, NULL, pose_thread, NULL);
    if (r != 0) {
        vlog("shutdown watcher thread creation failed: %s", strerror(r));
        startup_failed = 1;
        goto shutdown;
    }
    pthread_detach(th);
    if (opt_video) {
        r = pthread_create(&decode_th, NULL, decode_thread, NULL);
        if (r != 0) {
            vlog("decode thread creation failed: %s", strerror(r));
            startup_failed = 1;
            goto shutdown;
        }
        decode_started = 1;
    }
    /* a session bridge (-1, started by the PC) skips the waiting screen: the PC connects
     * within a second, and its stream may need the decoder opened at its own size */
    if (!opt_once) show_waiting();

    if (opt_port >= 0) {
        ls = g_ls = socket(AF_INET, SOCK_STREAM, 0);
        struct sockaddr_in addr = { .sin_family = AF_INET, .sin_port = htons((uint16_t)opt_port) };
        addr.sin_addr.s_addr = htonl(opt_any_addr ? INADDR_ANY : INADDR_LOOPBACK);
        if (ls < 0) {
            vlog("socket: %s (link stream only)", strerror(errno));
        } else {
            int one = 1;
            setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
            if (bind(ls, (struct sockaddr *)&addr, sizeof(addr)) < 0 || listen(ls, 1) < 0) {
                vlog("bind/listen :%d failed: %s (link stream only)", opt_port, strerror(errno));
                close(ls);
                ls = g_ls = -1;
            } else {
                socklen_t al = sizeof(addr);   /* -p 0: the port the kernel picked (tests) */
                if (getsockname(ls, (struct sockaddr *)&addr, &al) == 0) opt_port = ntohs(addr.sin_port);
                vlog("listening on %s:%d", opt_any_addr ? "0.0.0.0" : "127.0.0.1", opt_port);
                ready_write();
            }
        }
    }

    /* The link stream, and TCP with -p: one client at a time. A session bridge (-1) that no client
     * reaches in FIRST_CLIENT_S gives the display back. */
    if (sls >= 0) ready_write();
    int served = 0;
    uint64_t first_deadline = now_us() + FIRST_CLIENT_S * 1000000ull;
    while (!g_exit) {
        if (opt_once && !served && now_us() >= first_deadline) {
            vlog("no client within %d s; exiting", FIRST_CLIENT_S);
            break;
        }
        struct pollfd pfds[2];
        nfds_t nfd = 0;
        int ls_index = -1, sls_index = -1;
        if (ls >= 0) { ls_index = (int)nfd; pfds[nfd++] = (struct pollfd){ .fd = ls, .events = POLLIN }; }
        if (sls >= 0) { sls_index = (int)nfd; pfds[nfd++] = (struct pollfd){ .fd = sls, .events = POLLIN }; }
        int ready = poll(pfds, nfd, 500);       /* the timeout re-checks the first client's deadline */
        if (ready < 0) {
            if (errno == EINTR) continue;
            if (!g_exit) vlog("poll: %s", strerror(errno));
            break;
        }
        if (ready == 0) continue;
        int stream = sls_index >= 0 && (pfds[sls_index].revents & POLLIN);
        if (!stream && (ls_index < 0 || !(pfds[ls_index].revents & POLLIN))) continue;
        int fd = stream ? tg_stream_accept(sls, 0) : accept(ls, NULL, NULL);
        if (fd < 0) {
            if (errno == EINTR || errno == ETIMEDOUT) continue;
            if (!g_exit) vlog("accept: %s", strerror(errno));
            break;
        }
        served = 1;
        serve_client(fd, stream);
        if (opt_once) break;
    }

shutdown:
    ready_remove();                      /* first: a Launch must not take this bridge for ready */
    vlog("shutting down");
    pthread_mutex_lock(&g_q_mu);
    g_exit = 1;
    pthread_cond_broadcast(&g_q_cv);
    pthread_mutex_unlock(&g_q_mu);
    if (decode_started && g_pane_active) pthread_join(decode_th, NULL);   /* releases GFX1 */
    else if (decode_started) pthread_detach(decode_th);
    if (ls >= 0) close(ls);
    if (opt_headtrack) headtrack_stop();
    dispout_stereo_off();                /* VOP0 back to the 2D timing */
    restore_arhome();
    if (g_gui_hidden) gui_hide_end();    /* core.display shows the GUI plane again */
    if (g_log) fclose(g_log);
    _exit(startup_failed ? 1 : 0);   /* don't run DJI framework atexit/destructors */
}
