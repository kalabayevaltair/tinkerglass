/*
 * The switch to SELinux permissive: `tgd boot`'s, after every boot gate, and the host's server's
 * when it starts over ADB (docs/safety.md, I8; why: docs/architecture.md). DJI's `setenforce 0` is
 * reachable only through its ADB-enable handler, so this clears the enforce byte through /dev/mem,
 * which dji_services and the ADB shell may map. RAM only.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#include "tgd.h"

int selinux_permissive(const char *comp, const char *who) {
    static const uint32_t addrs[] = TG_SELINUX_STATE, sigs[] = TG_SELINUX_SIGNATURE;
    int lost = 0;
#ifdef TG_HOST
    /* TG_TEST_SELINUX_STUCK: the store is lost, leaving the caller to see it still enforcing (as on
     * a unit whose /dev/mem refuses it). A host cannot get that from file modes: root writes 0444. */
    lost = getenv("TG_TEST_SELINUX_STUCK") != NULL;
#endif
    char p[TGC_PATH_MAX];
    P(p, TG_PATH_DEV_MEM);
    int fd = open(p, O_RDWR | O_SYNC | O_CLOEXEC);
    if (fd < 0) {
        tgc_log('W', comp, "%s: cannot open %s: %s", who, TG_PATH_DEV_MEM, strerror(errno));
        return -1;
    }
    long page = sysconf(_SC_PAGESIZE);
    int rc = -1;
    for (int i = 0; i < TG_SELINUX_STATE_COUNT && rc < 0; i++) {
        uint32_t a = addrs[i], base = a & ~(uint32_t)(page - 1);
        size_t len = (a - base) + 4 + TG_SELINUX_ENFORCE_OFFSET;
        uint8_t *m = mmap(NULL, len, PROT_READ | PROT_WRITE, MAP_SHARED, fd, (off_t)base);
        if (m == MAP_FAILED) {
            tgc_log('W', comp, "%s: cannot map 0x%x: %s", who, (unsigned)base, strerror(errno));
            continue;
        }
        uint32_t word = *(volatile uint32_t *)(m + (a - base));
        for (int s = 0; s < TG_SELINUX_SIGNATURE_COUNT; s++) {
            if (word != sigs[s]) continue;
            if (*(volatile uint8_t *)(m + (a - base) + TG_SELINUX_ENFORCE_OFFSET))
                tgc_log('I', comp, "%s: SELinux permissive (selinux_state at 0x%x)", who, (unsigned)a);
            if (!lost) *(volatile uint8_t *)(m + (a - base) + TG_SELINUX_ENFORCE_OFFSET) = 0;
            rc = 0;
            break;
        }
        munmap(m, len);
    }
    close(fd);
    if (rc < 0) tgc_log('W', comp, "%s: no known selinux_state address matched", who);
    return rc;
}

/* 1 enforcing, 0 permissive, -1 unknown: what the kernel uses now. Right after the write above it
 * can still read 1 for a moment (seen on hardware: the write goes around the CPU's cached copy),
 * so a caller that needs permissive looks again for a few seconds. Under enforcing the goggles deny
 * the read itself (EACCES), so a stock boot answers -1: a caller that needs permissive must switch
 * on anything but 0. Host builds read the fake /dev/mem's enforce byte instead (there is no kernel
 * to ask). */
int selinux_enforcing(void) {
#ifdef TG_HOST
    static const uint32_t addrs[] = TG_SELINUX_STATE, sigs[] = TG_SELINUX_SIGNATURE;
    char p[TGC_PATH_MAX];
    P(p, TG_PATH_DEV_MEM);
    int fd = open(p, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    int r = -1;
    for (int i = 0; i < TG_SELINUX_STATE_COUNT && r < 0; i++) {
        uint8_t b[4 + TG_SELINUX_ENFORCE_OFFSET];
        if (pread(fd, b, sizeof b, (off_t)addrs[i]) != (ssize_t)sizeof b) continue;
        uint32_t word = (uint32_t)b[0] | (uint32_t)b[1] << 8 | (uint32_t)b[2] << 16 | (uint32_t)b[3] << 24;
        for (int s = 0; s < TG_SELINUX_SIGNATURE_COUNT; s++)
            if (word == sigs[s]) r = b[TG_SELINUX_ENFORCE_OFFSET] != 0;
    }
    close(fd);
    /* TG_TEST_SELINUX_DENIED: as on the goggles under enforcing, where the read is denied, so the
     * mode cannot be told while the store still says enforcing. */
    if (getenv("TG_TEST_SELINUX_DENIED") && r == 1) r = -1;
    return r;
#else
    char v[8] = "";
    if (tgc_read("/sys/fs/selinux/enforce", v, sizeof v) <= 0) return -1;
    return v[0] == '0' ? 0 : v[0] == '1' ? 1 : -1;
#endif
}
