import sys
import types
import unittest
from unittest import mock

sys.modules.setdefault("boto3", types.ModuleType("boto3"))

import knowledge_service  # noqa: E402


def retrieve_response(results):
    return {"ResponseMetadata": {"HTTPStatusCode": 200}, "retrievalResults": results}


class KnowledgeRetrievalTest(unittest.TestCase):
    def retrieve(self, results):
        client = mock.Mock()
        client.retrieve.return_value = retrieve_response(results)
        with mock.patch.object(knowledge_service.boto3, "client", create=True, return_value=client):
            return knowledge_service.ExternalDatasetService.knowledge_retrieval(
                {"top_k": 3, "score_threshold": 0.0}, "query", "us-west-2:KBID"
            )

    def test_result_with_metadata_uses_source_uri_as_title(self):
        records = self.retrieve(
            [
                {
                    "content": {"text": "body"},
                    "score": 0.5,
                    "metadata": {"x-amz-bedrock-kb-source-uri": "s3://bucket/a.pdf"},
                    "location": {"type": "S3", "s3Location": {"uri": "s3://bucket/a.pdf"}},
                }
            ]
        )["records"]
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["title"], "s3://bucket/a.pdf")
        self.assertEqual(records[0]["content"], "body")

    def test_result_without_metadata_uses_s3_location_as_title(self):
        records = self.retrieve(
            [
                {
                    "content": {"text": "body"},
                    "score": 0.5,
                    "location": {"type": "S3", "s3Location": {"uri": "s3://bucket/b.pdf"}},
                }
            ]
        )["records"]
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["title"], "s3://bucket/b.pdf")
        self.assertEqual(records[0]["metadata"], {})
        self.assertEqual(records[0]["content"], "body")


if __name__ == "__main__":
    unittest.main()
