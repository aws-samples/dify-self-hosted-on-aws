# Squid config of the Agent (upstream copy)

The three files in this directory are copies of `docker/ssrf_proxy/` of langgenius/dify. They are not edited.
`AgentServices` gives them to the unmodified `ubuntu/squid` image as environment variables. Only the two
`dstdomain` lines of `squid-agent.conf.template` are replaced when the template is synthesized.

- Repository: https://github.com/langgenius/dify
- Tag: `1.18.0`
- Commit: `50abea97062110044f15d0e03ccecadd9ccc87ca`
- License: see `LICENSE` of the upstream repository (Dify Open Source License, with additional conditions)

| File in this directory       | Upstream path                                  | blob                                       |
| ---------------------------- | ---------------------------------------------- | ------------------------------------------ |
| `squid-agent.conf.template`  | `docker/ssrf_proxy/squid-agent.conf.template`  | `ef78ef07aab65ae0d7631e13e583d206c957c4ca` |
| `squid-common.conf.template` | `docker/ssrf_proxy/squid-common.conf.template` | `d3620dd0b8b17064aa6daebd7a4f1a9008f37c0e` |
| `docker-agent-entrypoint.sh` | `docker/ssrf_proxy/docker-agent-entrypoint.sh` | `0ea6adbfec9b64d03760180a9b409ffa2980e285` |

## Updating

1. Copy the three files of the new tag with `git show <tag>:docker/ssrf_proxy/<file>`, without any edit.
2. Check that `git hash-object` of each file is the blob of the new tag.
3. Update the tag, the commit and the blobs above, and the sha256 in `test/dify-agent-squid.test.ts`.
4. Check that the version of the Dify images (`imageTag`) is the same as the tag.
