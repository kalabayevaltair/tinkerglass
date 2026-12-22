/* Stand-in RTLD_LOCAL shared library B (SysV DT_HASH only) for device/sdk/test/sym.test.ts.
 * SPDX-License-Identifier: AGPL-3.0-or-later */
__attribute__((visibility("default"))) int tg_test_only_b(void) { return 222; }
__attribute__((visibility("default"))) int tg_test_shared(void) { return 20; }
