/* Host test of tutorial.h. SPDX-License-Identifier: AGPL-3.0-or-later */
#include <stdio.h>
#include "../tutorial.h"

#define CHECK(c, m) do { if (!(c)) { printf("FAIL: %s\n", m); fails++; } } while (0)

int main(void) {
    int fails = 0;
    uint64_t obj[0xe8 / 8], before[0xe8 / 8];
    uint32_t code[16] = { 0 };
    memset(obj, 0x5a, sizeof obj);
    memcpy(before, obj, sizeof obj);
    obj[TUTORIAL_STATE / 8] = before[TUTORIAL_STATE / 8] = 0x78;

    CHECK(tutorial_clear(obj, code) == 0 && !memcmp(obj, before, sizeof obj), "other code: the object is left alone");
    CHECK(tutorial_clear(obj, NULL) == 0 && !memcmp(obj, before, sizeof obj), "no code: the object is left alone");
    CHECK(tutorial_clear(NULL, code) == 0, "no object");

    static const uint32_t use[][2] = { { 0xf9401e60u, 0xb40004a0u }, { 0xf9401c00u, 0xb40000e0u } };   /* Goggles 3, N3 */
    for (int i = 0; i < 2; i++) {
        code[10] = use[i][0]; code[11] = use[1 - i][1];
        CHECK(tutorial_clear(obj, code) == 0 && !memcmp(obj, before, sizeof obj), "half of each: the object is left alone");
        code[11] = use[i][1];
        CHECK(tutorial_clear(obj, code) == 0x78, "says what was there");
        CHECK(obj[TUTORIAL_STATE / 8] == 0, "the pointer is clear");
        obj[TUTORIAL_STATE / 8] = 0x78;
        CHECK(!memcmp(obj, before, sizeof obj), "and nothing else has changed");
    }
    if (!fails) printf("OK\n");
    return fails != 0;
}
