/** Enable react-test-renderer `act()` in Node before React loads (import this file first). */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
