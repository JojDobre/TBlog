/**
 * Volania externých API s časovým limitom a čitateľnou chybou.
 */

'use strict';

class ApiError extends Error {
  constructor(service, status, detail) {
    super(`${service}: HTTP ${status}${detail ? ' — ' + detail : ''}`);
    this.name = 'ApiError';
    this.service = service;
    this.status = status;
  }
}

/**
 * fetch → JSON. Pri HTTP chybe alebo vypršaní času vyhodí výnimku.
 */
async function requestJson(service, url, { timeoutMs = 10_000, ...options } = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // niektoré služby vracajú pri chybe HTML — do hlášky ho neťaháme
  }
  if (!res.ok) {
    const detail = body && (body.message || body.error?.message || body.error);
    throw new ApiError(service, res.status, typeof detail === 'string' ? detail.slice(0, 200) : '');
  }
  return body;
}

module.exports = { requestJson, ApiError };
