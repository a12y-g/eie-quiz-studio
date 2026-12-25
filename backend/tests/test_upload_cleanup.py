import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import doc_parser


class UploadCleanupTests(unittest.TestCase):
    def test_referenced_source_upload_is_kept(self):
        with tempfile.TemporaryDirectory() as tmp:
            uploads = Path(tmp)
            old_time = time.time() - 10 * 24 * 3600
            keep = uploads / "referenced.pdf"
            stale = uploads / "unused.pdf"
            for path in (keep, stale):
                path.write_bytes(b"pdf")
                os.utime(path, (old_time, old_time))
            with patch.object(doc_parser, "UPLOADS_DIR", uploads):
                removed = doc_parser.cleanup_stale_uploads(
                    max_age_hours=168.0, keep_names={"referenced.pdf"}
                )
            self.assertEqual(removed, 1)
            self.assertTrue(keep.exists())
            self.assertFalse(stale.exists())


if __name__ == "__main__":
    unittest.main()
