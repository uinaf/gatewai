# Durable usage queue

Set `GATEWAI_USAGE_DB` to a file path, and the gateway keeps each usage event
there until a collector confirms it. Without it, CLIProxyAPI's own queue stays
and each read consumes the returned events. The [console](../console/README.md#run)
is such a collector. Both endpoints are under `/v8/management`.

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/observability/usage/queue` | GET | Read usage events (`count` defaults to 1). With durable delivery, send `X-Gatewai-Delivery: 1` or receive 409. Unacknowledged records replay with the same `request_id`. Without durable delivery, each read consumes the returned array. |
| `/observability/usage/queue/ack` | POST | After persisting durable records, send a JSON array of 1–500 `request_id` UUIDs. A 200 response with `{"acknowledged":true}` means the batch was processed. Unknown and previously acknowledged IDs are ignored. Avoid `null` entries: they decode as the zero UUID. Returns 400 if decoding fails or the count is outside 1–500, 409 if durable delivery is disabled, or 503 on storage failure. |

## Queue state

With `GATEWAI_USAGE_DB` configured, GET returns up to 500 `records`, a
`storage_error` flag and, when the database can be read, a `queue` object.
Missing `queue` means the backlog is unknown. A read can return valid records
while `storage_error` is true: the flag covers storage or publish failures in
the last 15 minutes of this process, plus any batch the gateway blocks now.

| Field | Meaning |
| --- | --- |
| `queue.depth` | All pending records, including those returned or blocked. At 100,000 the gateway rejects new publishes until acknowledgements free space. |
| `queue.oldest_at` | UTC time from the first pending UUIDv7, or `null` if unavailable. This measures enqueue time, which can differ from the request timestamp. |
| `queue.lost` | Cumulative failed durable publishes, including storage failures, a full queue and encoded records over 16,384 bytes. |
| `queue.blocked` | The gateway withheld the entire requested batch because a key was invalid, its `request_id` did not match, or the response could not encode a record. |

`lost` counts events that reached the durable publisher. It excludes events
filtered before publication, failed reads or acknowledgements, and records
retained for replay. It includes losses awaiting persistence. A restart
restores the committed count from the same database; any uncommitted increment
can disappear. Inference can continue while usage publication fails.

When the gateway blocks a batch, it returns `records: []` and
`storage_error: true`, leaving all records pending. Even with `blocked: false`,
the console rejects the whole batch if it exceeds the requested count, repeats
an ID or fails the [delivery schema](../console/src/server/management/schema.ts).
For example, each delivery needs a UUID `request_id`, a parseable timestamp,
a 64-character lowercase hexadecimal `client_hash`, and string `provider` and
`model` fields. The console preserves the gateway's `storage_error` value and
sends no acknowledgement for a rejected batch. Investigate the validation
failure before retrying. Acknowledge only records you have persisted.
