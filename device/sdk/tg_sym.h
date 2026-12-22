/*
 * tg_sym.h — dynamic symbol lookup across RTLD_LOCAL libraries.
 *
 * On DJI Goggles N3, dji_glasses loads libew_gls.so (and friends) with dlopen(..., RTLD_LOCAL),
 * so dlsym(RTLD_DEFAULT, ...) and dlsym(RTLD_NEXT, ...) from preloaded mods return NULL.
 *
 * Fast path (identical to G3): dlsym(RTLD_DEFAULT / RTLD_NEXT) first. On miss, walks loaded ELF
 * objects with dl_iterate_phdr: tries dlopen(path, RTLD_NOW | RTLD_LOCAL | RTLD_NOLOAD) + dlsym
 * (outside the phdr lock to avoid linker-lock recursion), then falls back to searching each
 * object's dynamic symbol table (DT_GNU_HASH or DT_HASH) directly.
 *
 * Positive results are cached (mutex-protected, no heap allocation). Misses are not cached so a
 * library dlopen'd after tg_mod_init is found once loaded.
 *
 * Callers must define _GNU_SOURCE before system headers (already set by preload mods and -std=gnu11
 * device builds). Header-only so preload mods and host tests can include it directly.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TG_SYM_H
#define TG_SYM_H

#include <dlfcn.h>
#include <elf.h>
#include <link.h>
#include <pthread.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define TG_SYM_CACHE_MAX 128
#define TG_SYM_NAME_MAX  160
#define TG_SYM_MAX_OBJS  192
#define TG_SYM_POOL_SZ   6144

typedef struct {
    char name[TG_SYM_NAME_MAX];
    const void *self;
    unsigned char is_next;
    void *addr;
} tg_sym_entry;

static struct {
    pthread_mutex_t mu;
    int count;
    tg_sym_entry ent[TG_SYM_CACHE_MAX];
#ifdef TG_HOST
    int no_noload;
    int no_gnu_hash;
    unsigned noload_hits;
    unsigned dynsym_hits;
    unsigned cache_hits;
#endif
} tg_sym_state = { .mu = PTHREAD_MUTEX_INITIALIZER };

static inline int tg_sym_skip_vdso(const char *name) {
    return name && (!strcmp(name, "linux-vdso.so.1") || !strcmp(name, "[vdso]"));
}

static inline int tg_sym_in_loads(const struct dl_phdr_info *info, uintptr_t addr) {
    for (unsigned i = 0; i < info->dlpi_phnum; i++) {
        const ElfW(Phdr) *ph = &info->dlpi_phdr[i];
        if (ph->p_type != PT_LOAD) continue;
        uintptr_t lo = (uintptr_t)info->dlpi_addr + (uintptr_t)ph->p_vaddr;
        uintptr_t hi = lo + (uintptr_t)ph->p_memsz;
        if (hi >= lo && addr >= lo && addr < hi) return 1;
    }
    return 0;
}

/* Bionic leaves PT_DYNAMIC pointers unrelocated while glibc relocates them in place; accept
 * whichever form falls inside a PT_LOAD segment of this object. */
static inline uintptr_t tg_sym_dptr(const struct dl_phdr_info *info, ElfW(Addr) raw) {
    if (!raw) return 0;
    uintptr_t v = (uintptr_t)raw;
    if (tg_sym_in_loads(info, v)) return v;
    uintptr_t rel = v + (uintptr_t)info->dlpi_addr;
    return tg_sym_in_loads(info, rel) ? rel : 0;
}

static inline uint32_t tg_sym_gnu_hash(const char *s) {
    uint32_t h = 5381u;
    for (const unsigned char *p = (const unsigned char *)s; *p; p++)
        h = (h << 5) + h + *p;
    return h;
}

static inline uint32_t tg_sym_elf_hash(const char *s) {
    uint32_t h = 0;
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        h = (h << 4) + *p;
        uint32_t g = h & 0xf0000000u;
        if (g) h ^= g >> 24;
        h &= ~g;
    }
    return h;
}

static inline int tg_sym_elf_match(const ElfW(Sym) *s, const char *strtab, size_t strsz, const char *name) {
    if (s->st_shndx == SHN_UNDEF) return 0;
    unsigned bind = (unsigned)(s->st_info >> 4);
    unsigned type = (unsigned)(s->st_info & 0xfu);
    int ok_bind = (bind == STB_GLOBAL || bind == STB_WEAK);
#ifdef STB_GNU_UNIQUE
    if (bind == STB_GNU_UNIQUE) ok_bind = 1;
#endif
    if (!ok_bind) return 0;
#ifdef STT_GNU_IFUNC
    if (type == STT_GNU_IFUNC) return 0;
#endif
    (void)type;
    if (strsz && s->st_name >= strsz) return 0;
    return strcmp(strtab + s->st_name, name) == 0;
}

static inline void *tg_sym_elf_addr(const struct dl_phdr_info *info, const ElfW(Sym) *s) {
    if (s->st_shndx == SHN_ABS) return (void *)(uintptr_t)s->st_value;
    if (s->st_value == 0) return NULL;
    return (void *)((uintptr_t)info->dlpi_addr + (uintptr_t)s->st_value);
}

static inline void *tg_sym_gnu_lookup(const struct dl_phdr_info *info,
                                      const ElfW(Sym) *symtab, const char *strtab, size_t strsz,
                                      const uint32_t *gnu, const char *name) {
    uint32_t nbuckets = gnu[0], symoff = gnu[1], bloom_sz = gnu[2], bloom_shift = gnu[3];
    if (!nbuckets || !bloom_sz) return NULL;
    const ElfW(Addr) *bloom = (const ElfW(Addr) *)(const void *)(gnu + 4);
    const uint32_t *buckets = (const uint32_t *)(const void *)(bloom + bloom_sz);
    const uint32_t *chains = buckets + nbuckets;
    uint32_t h = tg_sym_gnu_hash(name);
    if (bloom_shift < 32u) {
        unsigned bits = (unsigned)(sizeof(ElfW(Addr)) * 8u);
        ElfW(Addr) word = bloom[(h / bits) % bloom_sz];
        ElfW(Addr) mask = ((ElfW(Addr))1u << (h % bits)) |
                          ((ElfW(Addr))1u << ((h >> bloom_shift) % bits));
        if ((word & mask) != mask) return NULL;
    }
    uint32_t idx = buckets[h % nbuckets];
    if (idx < symoff) return NULL;
    for (;; idx++) {
        uint32_t ch = chains[idx - symoff];
        if ((ch | 1u) == (h | 1u)) {
            const ElfW(Sym) *s = &symtab[idx];
            if (tg_sym_elf_match(s, strtab, strsz, name)) {
                void *p = tg_sym_elf_addr(info, s);
                if (p) return p;
            }
        }
        if (ch & 1u) break;
    }
    return NULL;
}

static inline void *tg_sym_sysv_lookup(const struct dl_phdr_info *info,
                                       const ElfW(Sym) *symtab, const char *strtab, size_t strsz,
                                       const uint32_t *sysv, const char *name) {
    uint32_t nbucket = sysv[0], nchain = sysv[1];
    if (!nbucket || !nchain) return NULL;
    const uint32_t *buckets = sysv + 2;
    const uint32_t *chains = buckets + nbucket;
    uint32_t h = tg_sym_elf_hash(name);
    for (uint32_t idx = buckets[h % nbucket], steps = 0;
         idx != STN_UNDEF && idx < nchain && steps < nchain;
         idx = chains[idx], steps++) {
        const ElfW(Sym) *s = &symtab[idx];
        if (tg_sym_elf_match(s, strtab, strsz, name)) {
            void *p = tg_sym_elf_addr(info, s);
            if (p) return p;
        }
    }
    return NULL;
}

typedef struct {
    const void *self;
    int is_next;
    int seen_self;
    const char *paths[TG_SYM_MAX_OBJS];
    int npaths;
    char pool[TG_SYM_POOL_SZ];
    size_t used;
} tg_sym_collect;

static inline int tg_sym_collect_cb(struct dl_phdr_info *info, size_t size, void *data) {
    (void)size;
    tg_sym_collect *c = (tg_sym_collect *)data;
    if (c->is_next && !c->seen_self) {
        if (tg_sym_in_loads(info, (uintptr_t)c->self)) c->seen_self = 1;
        return 0;
    }
    if (!info->dlpi_name || !info->dlpi_name[0] || tg_sym_skip_vdso(info->dlpi_name)) return 0;
    if (c->npaths >= TG_SYM_MAX_OBJS) return 0;
    size_t len = strlen(info->dlpi_name) + 1;
    if (c->used + len > sizeof c->pool) return 0;
    char *dst = c->pool + c->used;
    memcpy(dst, info->dlpi_name, len);
    c->used += len;
    c->paths[c->npaths++] = dst;
    return 0;
}

/* A handle can resolve through dependencies. Check the actual definition
 * against loader order, independent of the bounded list of candidate paths. */
typedef struct {
    const void *self, *result;
    int seen_self;
} tg_sym_order;

static inline int tg_sym_order_cb(struct dl_phdr_info *info, size_t size, void *data) {
    (void)size;
    tg_sym_order *q = (tg_sym_order *)data;
    if (!q->seen_self) {
        q->seen_self = tg_sym_in_loads(info, (uintptr_t)q->self);
        return 0;
    }
    return tg_sym_in_loads(info, (uintptr_t)q->result);
}

static inline void *tg_sym_noload(const char *name, const void *self_addr, int is_next) {
    tg_sym_collect c;
    c.self = self_addr;
    c.is_next = is_next;
    c.seen_self = 0;
    c.npaths = 0;
    c.used = 0;
    dl_iterate_phdr(tg_sym_collect_cb, &c);
    for (int i = 0; i < c.npaths; i++) {
        void *h = dlopen(c.paths[i], RTLD_NOW | RTLD_LOCAL | RTLD_NOLOAD);
        if (!h) continue;
        void *p = dlsym(h, name);
        dlclose(h);
        if (!p) continue;
        if (is_next) {
            tg_sym_order order = { self_addr, p, 0 };
            if (!dl_iterate_phdr(tg_sym_order_cb, &order)) continue;
        }
        return p;
    }
    return NULL;
}

typedef struct {
    const char *name;
    const void *self;
    int is_next;
    int seen_self;
    void *out;
} tg_sym_dynsym_q;

static inline int tg_sym_dynsym_cb(struct dl_phdr_info *info, size_t size, void *data) {
    (void)size;
    tg_sym_dynsym_q *q = (tg_sym_dynsym_q *)data;
    if (q->is_next && !q->seen_self) {
        if (tg_sym_in_loads(info, (uintptr_t)q->self)) q->seen_self = 1;
        return 0;
    }
    if (tg_sym_skip_vdso(info->dlpi_name)) return 0;
    const ElfW(Dyn) *dyn = NULL;
    for (unsigned i = 0; i < info->dlpi_phnum; i++) {
        if (info->dlpi_phdr[i].p_type == PT_DYNAMIC) {
            dyn = (const ElfW(Dyn) *)(uintptr_t)(info->dlpi_addr + info->dlpi_phdr[i].p_vaddr);
            break;
        }
    }
    if (!dyn) return 0;
    const ElfW(Sym) *symtab = NULL;
    const char *strtab = NULL;
    const uint32_t *gnu = NULL, *sysv = NULL;
    size_t strsz = 0, syment = sizeof(ElfW(Sym));
    for (const ElfW(Dyn) *d = dyn; d->d_tag != DT_NULL; d++) {
        switch (d->d_tag) {
        case DT_SYMTAB: symtab = (const ElfW(Sym) *)tg_sym_dptr(info, d->d_un.d_ptr); break;
        case DT_STRTAB: strtab = (const char *)tg_sym_dptr(info, d->d_un.d_ptr); break;
        case DT_STRSZ: strsz = (size_t)d->d_un.d_val; break;
        case DT_SYMENT: syment = (size_t)d->d_un.d_val; break;
        case DT_GNU_HASH: gnu = (const uint32_t *)tg_sym_dptr(info, d->d_un.d_ptr); break;
        case DT_HASH: sysv = (const uint32_t *)tg_sym_dptr(info, d->d_un.d_ptr); break;
        default: break;
        }
    }
    if (!symtab || !strtab || syment != sizeof(ElfW(Sym))) return 0;
    void *p = NULL;
    int use_gnu = gnu != NULL;
#ifdef TG_HOST
    if (__atomic_load_n(&tg_sym_state.no_gnu_hash, __ATOMIC_RELAXED)) use_gnu = 0;
#endif
    if (use_gnu) p = tg_sym_gnu_lookup(info, symtab, strtab, strsz, gnu, q->name);
    else if (sysv) p = tg_sym_sysv_lookup(info, symtab, strtab, strsz, sysv, q->name);
    if (p && (!q->is_next || p != q->self)) {
        q->out = p;
        return 1;
    }
    return 0;
}

static inline void *tg_sym_dynsym(const char *name, const void *self_addr, int is_next) {
    tg_sym_dynsym_q q = { name, self_addr, is_next, 0, NULL };
    dl_iterate_phdr(tg_sym_dynsym_cb, &q);
    return q.out;
}

static inline void *tg_sym_lookup(const char *name, const void *self_addr, int is_next) {
    if (!name || !name[0]) return NULL;
    const void *key_self = is_next ? self_addr : NULL;

    pthread_mutex_lock(&tg_sym_state.mu);
    for (int i = 0; i < tg_sym_state.count; i++) {
        tg_sym_entry *e = &tg_sym_state.ent[i];
        if (e->is_next == (unsigned char)is_next && e->self == key_self && !strcmp(e->name, name)) {
            void *hit = e->addr;
#ifdef TG_HOST
            tg_sym_state.cache_hits++;
#endif
            pthread_mutex_unlock(&tg_sym_state.mu);
            return hit;
        }
    }
    pthread_mutex_unlock(&tg_sym_state.mu);

    void *p = NULL;
    if (!is_next) {
        p = dlsym(RTLD_DEFAULT, name);
    } else {
        /* RTLD_NEXT is relative to the caller, which may differ from self. */
        Dl_info caller, self;
        if (!self_addr || (dladdr(&tg_sym_state, &caller) && dladdr(self_addr, &self) &&
                           caller.dli_fbase == self.dli_fbase))
            p = dlsym(RTLD_NEXT, name);
        if (self_addr && p == self_addr) p = NULL;
    }

    if (!p) {
        const void *eff_self = is_next ? (self_addr ? self_addr : (const void *)&tg_sym_state) : NULL;
        int try_noload = 1;
#ifdef TG_HOST
        if (__atomic_load_n(&tg_sym_state.no_noload, __ATOMIC_RELAXED)) try_noload = 0;
#endif
        if (try_noload) {
            p = tg_sym_noload(name, eff_self, is_next);
#ifdef TG_HOST
            if (p) __atomic_add_fetch(&tg_sym_state.noload_hits, 1u, __ATOMIC_RELAXED);
#endif
        }
        if (!p) {
            p = tg_sym_dynsym(name, eff_self, is_next);
#ifdef TG_HOST
            if (p) __atomic_add_fetch(&tg_sym_state.dynsym_hits, 1u, __ATOMIC_RELAXED);
#endif
        }
    }

    if (p) {
        size_t len = strlen(name);
        if (len < TG_SYM_NAME_MAX) {
            pthread_mutex_lock(&tg_sym_state.mu);
            int dup = 0;
            for (int i = 0; i < tg_sym_state.count; i++) {
                tg_sym_entry *e = &tg_sym_state.ent[i];
                if (e->is_next == (unsigned char)is_next && e->self == key_self && !strcmp(e->name, name)) {
                    dup = 1;
                    break;
                }
            }
            if (!dup && tg_sym_state.count < TG_SYM_CACHE_MAX) {
                tg_sym_entry *e = &tg_sym_state.ent[tg_sym_state.count++];
                memcpy(e->name, name, len + 1);
                e->self = key_self;
                e->is_next = (unsigned char)is_next;
                e->addr = p;
            }
            pthread_mutex_unlock(&tg_sym_state.mu);
        }
    }
    return p;
}

/* Resolve `name` globally, falling back to loaded RTLD_LOCAL objects. */
static inline void *tg_sym(const char *name) {
    return tg_sym_lookup(name, NULL, 0);
}

/* Resolve the next definition of `name` after the object containing `self_addr` (NULL = this
 * object), falling back to loaded RTLD_LOCAL objects after it. */
static inline void *tg_sym_next(const char *name, const void *self_addr) {
    return tg_sym_lookup(name, self_addr, 1);
}

#ifdef TG_HOST
static inline void tg_sym_test_reset(void) {
    pthread_mutex_lock(&tg_sym_state.mu);
    tg_sym_state.count = 0;
    tg_sym_state.no_noload = 0;
    tg_sym_state.no_gnu_hash = 0;
    tg_sym_state.noload_hits = 0;
    tg_sym_state.dynsym_hits = 0;
    tg_sym_state.cache_hits = 0;
    pthread_mutex_unlock(&tg_sym_state.mu);
}

static inline void tg_sym_test_set_no_noload(int on) {
    __atomic_store_n(&tg_sym_state.no_noload, on, __ATOMIC_RELAXED);
}

static inline void tg_sym_test_set_no_gnu_hash(int on) {
    __atomic_store_n(&tg_sym_state.no_gnu_hash, on, __ATOMIC_RELAXED);
}

static inline unsigned tg_sym_test_noload_hits(void) {
    return __atomic_load_n(&tg_sym_state.noload_hits, __ATOMIC_RELAXED);
}

static inline unsigned tg_sym_test_dynsym_hits(void) {
    return __atomic_load_n(&tg_sym_state.dynsym_hits, __ATOMIC_RELAXED);
}

static inline unsigned tg_sym_test_cache_hits(void) {
    pthread_mutex_lock(&tg_sym_state.mu);
    unsigned n = tg_sym_state.cache_hits;
    pthread_mutex_unlock(&tg_sym_state.mu);
    return n;
}
#endif

#endif /* TG_SYM_H */
