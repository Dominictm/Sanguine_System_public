'use strict';

const { Readable } = require('node:stream');
const { request } = require('undici');

function responseHeaders(headers) {
  const normalized = new Headers();
  // Undici can attach symbol-keyed metadata to the header object. Only HTTP
  // header names belong in the Fetch API; retain each repeated value separately.
  for (const [name, value] of Object.entries(headers)) {
    for (const entry of Array.isArray(value) ? value : [value]) {
      if (entry !== undefined) normalized.append(name, entry);
    }
  }
  return normalized;
}

// Use one Undici implementation for both request handlers and the configured
// dispatcher (including the optional proxy). Node's built-in fetch can use a
// different handler API from the installed Undici version.
async function requestCloudResponse(url, { method, headers, body, signal, timeoutMs }) {
  const upstream = await request(url, {
    method,
    headers,
    body,
    signal,
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
  });
  const withoutBody = [204, 205, 304].includes(upstream.statusCode);
  if (withoutBody) await upstream.body.dump();
  return new Response(withoutBody ? null : Readable.toWeb(upstream.body), {
    status: upstream.statusCode,
    headers: responseHeaders(upstream.headers),
  });
}

module.exports = { requestCloudResponse, responseHeaders };
