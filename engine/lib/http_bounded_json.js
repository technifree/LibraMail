'use strict';

// The caller keeps its AbortController deadline active until parsing ends.
// Fetch exposes the decompressed byte stream, so the limit also applies to
// compressed HTTP responses. The json-only branch supports injected test clients.
async function readBoundedJson(response, maxBytes) {
  if (!response.body?.getReader) {
    if ('body' in response) throw new Error('INVALID_JSON');
    const payload = await response.json();
    if (Buffer.byteLength(JSON.stringify(payload) || '') > maxBytes) throw new Error('RESPONSE_TOO_LARGE');
    return payload;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error('RESPONSE_TOO_LARGE');
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
  } finally {
    // Do not wait for a remote stream to finish cancelling.
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
module.exports = { readBoundedJson };
