// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * screencast_bridge — streams the drone's video (the liveview, or the camera picture) to a PC
 * over a link stream (tg_stream.h) or TCP.
 *
 * Wire format: records of a 4-byte big-endian length and a payload that starts with a 4-byte
 * ASCII tag; integers big-endian. A record is at most TG_LIMIT_SCREENCAST_RECORD_MAX bytes
 * (contract/device.json, the PC's reader checks the same limit).
 *
 *   PC -> goggles
 *     HELO  u32 version, u32 nonce, u32 pixfmt, u32 scale, u32 fps
 *           (0 for pixfmt, scale or fps: the bridge's default; pixfmt 0 is H264; with pixfmt
 *           H264, the liveview stream, scale and fps must be 0; with pixfmt NV12, the drone's
 *           camera picture, scale and fps thin it)
 *     PING  u64 pc_us
 *     QUIT
 *   goggles -> PC
 *     INFO  u32 version, u32 nonce, u32 w, u32 h, u32 fps, u32 pixfmt
 *     FRAM  u64 pts_us, u32 seq, frame (with pixfmt H264 one Annex-B
 *           access unit of the liveview stream: an IDR frame comes with its SPS/PPS in front,
 *           and the first frame of a session is one; seq counts the frames sent, so a gap
 *           never appears; the stream resumes at an IDR frame after a drop; with pixfmt NV12 one
 *           frame of the drone's camera, w x h from INFO: w*h bytes of Y, then w*h/2 bytes of
 *           interleaved U and V, no padding; INFO comes after the first frame is in, so w x h
 *           are the real size; the newest frame wins when the PC is behind)
 *     PONG  u64 pc_us, u64 device_us
 *     STAT  u64 device_us (when the source's counters were read), u32 interval_ms, then over that interval: u32 in (frames the source
 *           made: MDC callbacks), u32 sent (FRAM records), u32 dropped
 *           (frames the bridge threw away or skipped), u32 queue (frames waiting now), u32 bytes
 *           (frame bytes sent), u32 min_frame, u32 max_frame, u32 keys (IDR frames sent),
 *           u32 lag_us (mean time from a frame's pts to the end of its socket write, to the USB
 *           pump or the TCP client; not delivery), u32 write_max_us (longest such write); once a second
 *     DONE  reason (text)
 *
 * A connection starts empty, but a PC may send more than one HELO. The bridge skips everything
 * before a HELO record; the PC skips everything before the INFO that carries its HELO's nonce. Both records have a fixed size, so their first 8 bytes are a
 * constant to look for. A stale HELO may be the one the bridge accepts: a later HELO with the
 * same request gets an INFO with its own nonce (the liveview resumes at an IDR frame), one with
 * another request ends the session. A record that went out in part is never followed by another.
 */
#ifndef TG_SCREENCAST_BRIDGE_H
#define TG_SCREENCAST_BRIDGE_H

#include <stddef.h>
#include <stdint.h>

#include "tg_contract.h"

#define SCREENCAST_VERSION      5u
#define SCREENCAST_PIXFMT_H264  1u
#define SCREENCAST_PIXFMT_NV12  2u
#define SCREENCAST_HELO_BODY    20u
#define SCREENCAST_INFO_BODY    24u
#define SCREENCAST_STAT_BODY    52u
#define SCREENCAST_FRAM_HEAD    20u    /* length, tag, pts, seq */

_Static_assert(SCREENCAST_FRAM_HEAD + TG_LIMIT_LIVEVIEW_AU_MAX + TG_LIMIT_LIVEVIEW_EXTRA_MAX <= TG_LIMIT_SCREENCAST_RECORD_MAX,
               "a liveview access unit fits a record");
_Static_assert(SCREENCAST_FRAM_HEAD + TG_LIVEVIEW_CLEAN_FRAME_MAX <= TG_LIMIT_SCREENCAST_RECORD_MAX,
               "a drone frame fits a record");

uint64_t now_us(void);
/* the bridge's log (bridge.log, under its quota) */
void vlog(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
/* the bridge was asked to exit (SIGTERM or SIGINT) */
int stopping(void);
/* $TG_RUN_DIR/<name>, default tinkerglass's run/screencast */
const char *tmp_path(const char *name);

/* ---- liveview.c: the encoded liveview stream of dji_media_server (contract "liveview") --- */
typedef struct {
    uint8_t *data;              /* malloc'd; the receiver frees it */
    size_t n;
    uint64_t pts_us;            /* now_us() when it arrived */
    int key;                    /* starts with SPS/PPS: a point to start decoding at */
} au_t;

/* 0, or -1 with the reason in why */
int  liveview_open(char *why, size_t n);
/* 1 an access unit in *out; 0 none within ms; -1 the media data service died */
int  liveview_next(au_t *out, int ms);
typedef struct {
    unsigned long callbacks;    /* buffers MDC delivered since open */
    unsigned long dropped;      /* frames thrown away: the PC fell behind, waiting for an IDR frame, or over the requested rate */
    unsigned queue;             /* access units waiting now */
    uint64_t t;                 /* now_us() when these were read */
} lv_counters_t;
void liveview_counters(lv_counters_t *c);
/* drop the queue and resume at the next IDR frame (a new PC reader starts there) */
void liveview_restart(void);
void liveview_close(void);

/* ---- drone.c: the drone's camera picture, NV12 frames (contract "liveview_clean") --------- */
typedef struct {
    uint8_t *data;              /* malloc'd, w*h*3/2 bytes (Y plane, then interleaved UV); the receiver frees it */
    size_t n;
    int w, h;
    uint64_t pts_us;            /* now_us() when its callback came, before the copy: the N+1 bound holds on these */
} dframe_t;

/* scale 1, 2 or 4; fps frames a second on average, at most N+1 in any N/fps seconds. 0 once a first frame is queued, or -1 with the reason in why */
int  drone_open(int scale, int fps, char *why, size_t n);
/* 1 a frame in *out; 0 none within ms; -1 the media data service died */
int  drone_next(dframe_t *out, int ms);
void drone_counters(lv_counters_t *c);
void drone_close(void);

#endif
