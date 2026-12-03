"""A write waits out other sessions' store saves instead of failing after 3 s.

Observed 2026-12-02: with 15 live sessions each holding store.lock about 0.6 s
per save, writes queued behind a burst failed "store writer is busy" and the
Track tool call returned "unsaved".
"""
import fcntl
import threading
import time
import unittest

import test_write_transactions as transactions

# Longer than the old 3 s wait, shorter than the store wait the helper allows.
HOLD_SECONDS = 5


class StoreLockWaitTests(transactions.TransactionFixture):

    def test_write_grant_waits_for_a_store_save_longer_than_3_seconds(self):
        self.start_success("lease")
        with (self.locks / "store.lock").open("a+") as store:
            fcntl.flock(store, fcntl.LOCK_EX)
            released = {}

            def release():
                released["at"] = time.monotonic()
                fcntl.flock(store, fcntl.LOCK_UN)

            timer = threading.Timer(HOLD_SECONDS, release)
            timer.start()
            self.addCleanup(timer.cancel)
            writer = self.spawn("write")
            receipt = writer.read_record(HOLD_SECONDS + 12)
            granted = time.monotonic()
            timer.join()
        self.assertIs(receipt.get("ok"), True, receipt)
        self.assertEqual(receipt.get("mode"), "write")
        self.require_transaction(receipt)
        self.assertGreaterEqual(granted, released["at"],
                                "the grant must follow the other save's release")


if __name__ == "__main__":
    unittest.main()
