/*
 * core.hub internals: the provider interface.
 *
 * A provider owns one piece of hardware and serves one topic. The hub core does everything
 * that is the same for all of them: the socket, clients, the version check, the reference
 * count per topic and the non-blocking fan-out. A provider only says what "first subscriber"
 * and "last subscriber gone" mean for its hardware, and publishes what it reads.
 *
 * Providers are compiled in (docs/architecture.md, "Shared hardware"): the IMU today; the screen
 * grant and the buttons would be further entries in hub.c's table, with the
 * same start/stop/shutdown shape (an exclusive one would refuse a second subscriber).
 *
 * Everything runs on the hub's single thread; no callback may block for long (the IMU's only
 * blocking step is its shutdown, which is bounded).
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef HUB_H
#define HUB_H

#include <stddef.h>
#include <stdint.h>

#include "tg_hub.h"
#include "tgc.h"

typedef struct hub_provider {
    const char *name;                             /* for the log */
    int topic;                                    /* TG_HUB_TOPIC_* */
    int exclusive;                                /* 1: at most one subscriber at a time */
    void (*init)(void);                           /* once, before clients can connect */
    int (*start)(const char *who, pid_t pid);     /* first subscriber; 0 ok, < 0 refuses (TG_HUB_E_*) */
    void (*stop)(void);                           /* last subscriber left (unsubscribed or socket closed) */
    int (*keepalive)(int64_t now_ms);             /* optional: refresh lease; 0 ok, < 0 error */
    int (*fd)(void);                              /* an fd the hub polls for input on its behalf, or -1 */
    void (*readable)(void);                       /* that fd is readable or hung up */
    void (*tick)(int64_t now_ms);                 /* every loop iteration (at least every 100 ms) */
    void (*shutdown)(void);                       /* the hub exits: leave the hardware stopped; bounded */
} hub_provider;

extern const hub_provider hub_imu;
extern const hub_provider hub_usb;

/* For providers. hub_publish: one sample to every subscriber of the topic; never blocks: a
 * client whose socket is full misses it (the seq gap tells it how many). hub_event: an
 * TG_HUB_EVENT with that status to every subscriber. hub_drop_topic: send TG_HUB_EVENT with
 * status and revoke all subscribers of topic (without calling stop() again). */
void hub_publish(int topic, const void *payload, size_t len);
void hub_event(int topic, int status);
void hub_drop_topic(int topic, int status);
int hub_subscribers(int topic);

/* The IMU helper and stopper (imu.c), and USB host recovery (usb.c), entered from main(). */
int imu_helper_main(void);
int imu_stop_cli(int force);
int usb_restore_cli(int force);

/* The hub's own binary, for helpers it starts (fork + exec, a fresh process image). */
#define HUB_SELF "/proc/self/exe"

#endif
