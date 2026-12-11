// BigBlueButton HTTP API: signed calls, create, join (redirect=false), endpoint discovery.
import { createHash, randomUUID } from 'node:crypto';
import { config, getSecret } from './env.mjs';

const CHECKSUM_ALGO = 'sha256';

function sign(call, query) {
  return createHash(CHECKSUM_ALGO).update(call + query + getSecret()).digest('hex');
}

function queryString(params) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
}

function xmlField(xml, name) {
  const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? m[1].trim() : undefined;
}

export async function apiCall(call, params = {}) {
  const query = queryString(params);
  const url = `${config.apiBase}/${call}?${query}${query ? '&' : ''}checksum=${sign(call, query)}`;
  const res = await fetch(url, { redirect: 'manual' });
  const body = await res.text();
  return {
    status: res.status,
    body,
    returncode: xmlField(body, 'returncode'),
    messageKey: xmlField(body, 'messageKey'),
    field: (name) => xmlField(body, name),
    cookies: res.headers.getSetCookie(),
    location: res.headers.get("location"),
  };
}

export async function createMeeting(extra = {}) {
  const meetingID = `conformance-${randomUUID()}`;
  const r = await apiCall('create', { name: 'Conformance test', meetingID, record: 'false', ...extra });
  if (r.returncode !== 'SUCCESS') {
    throw new Error(`create failed: ${r.status} ${r.messageKey || ''}`);
  }
  return { meetingID, internalMeetingID: r.field('internalMeetingID') };
}

export async function endMeeting(meetingID) {
  return apiCall('end', { meetingID });
}

/** Join with redirect=false. Returns the tokens and the session cookie header to reuse. */
export async function joinMeeting(meetingID, { fullName, role = 'VIEWER', ...extra }) {
  const r = await apiCall('join', { meetingID, fullName, role, redirect: 'false', ...extra });
  if (r.returncode !== 'SUCCESS') {
    throw new Error(`join failed: ${r.status} ${r.messageKey || ''}`);
  }
  const cookie = r.cookies.map((c) => c.split(';')[0]).join('; ');
  return {
    sessionToken: r.field('session_token'),
    authToken: r.field('auth_token'),
    userId: r.field('user_id'),
    meetingId: r.field('meeting_id'),
    guestStatus: r.field('guestStatus'),
    url: r.field('url'),
    cookie,
  };
}

/** GET /bigbluebutton/api as JSON. bbb-web needs Content-Type: application/json, even on a GET. */
export async function apiIndex({ json = true } = {}) {
  const res = await fetch(config.apiBase, json ? { headers: { 'Content-Type': 'application/json' } } : {});
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text).response;
  } catch {
    data = undefined;
  }
  return { status: res.status, contentType: res.headers.get('content-type') || '', text, data };
}
