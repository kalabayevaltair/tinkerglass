/* Stand-in RTLD_LOCAL shared library A for device/sdk/test/sym.test.ts.
 * SPDX-License-Identifier: AGPL-3.0-or-later */
__attribute__((visibility("default"))) int tg_test_data_a = 42;
__attribute__((visibility("default"))) int tg_test_only_a(void) { return 111; }
__attribute__((visibility("default"))) int tg_test_shared(void) { return 10; }
__attribute__((visibility("default"))) int tg_test_interposed(void) { return 200; }
