// Proposal: jfederico/bigbluebutton#18. With liveTranscription disabled (disabledFeatures), the
// server ignores userSetSpeechLocale: the user's speech locale stays unset and no transcription
// caption locale is added. Stock BigBlueButton applies it, as html5 only hides the controls.
//
// Each case has its own meeting. The control, a meeting without disabled features, shows the
// locale would have been seen had it been set.
// Run with `npm run test:proposals`. Needs the API secret.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { config, requireSecret } from '../../lib/env.mjs';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../../lib/api.mjs';
import { GqlClient } from '../../lib/gql.mjs';

// How long to watch for a locale that must not be set. On stock it shows within a second.
const NO_CHANGE_WAIT_MS = 6000;
const LOCALE = 'en-US';

const USER_CURRENT = `subscription userCurrentSubscription {
  user_current { userId authToken joined speechLocale }
}`;
const JOIN = `mutation ConformanceUserJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;
const SET_LOCALE = `mutation ConformanceSetSpeechLocale($locale: String!, $provider: String!) {
  userSetSpeechLocale(locale: $locale, provider: $provider)
}`;
const ACTIVE_LOCALES = 'subscription ConformanceActiveLocales { caption_activeLocales { locale captionType } }';

const meetings = [];
let wsUrl;

async function connectAndJoin(user) {
  const c = new GqlClient(wsUrl, { cookie: user.cookie });
  const r = await c.connectAs(user.sessionToken);
  assert.equal(r.ok, true, `connection refused: ${JSON.stringify(r.error || r.closed)}`);
  const cur = await c.waitFor(USER_CURRENT, (d) => d.user_current?.[0]?.authToken, { operationName: 'userCurrentSubscription' });
  const res = await c.request(JOIN, { authToken: cur.user_current[0].authToken, clientType: 'conformance', clientIsMobile: false },
    'ConformanceUserJoin');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  await c.waitFor(USER_CURRENT, (d) => d.user_current?.[0]?.joined === true, { operationName: 'userCurrentSubscription' });
  return c;
}

// A meeting with the given create parameters, where a user sets their speech locale. Returns the
// user's speech locale and the meeting's transcription caption locales once the locale shows, or
// after NO_CHANGE_WAIT_MS if it never does.
async function setSpeechLocale(createParams) {
  if (!wsUrl) wsUrl = (await apiIndex()).data.graphqlWebsocketUrl.replace(/^http/, 'ws');
  const meeting = await createMeeting(createParams);
  meetings.push(meeting);
  const c = await connectAndJoin(await joinMeeting(meeting.meetingID, { fullName: 'Speaker', role: 'MODERATOR' }));

  const shown = c.waitFor(USER_CURRENT, (d) => d.user_current?.[0]?.speechLocale === LOCALE,
    { operationName: 'userCurrentSubscription', timeoutMs: NO_CHANGE_WAIT_MS }).then(() => true, () => false);
  const res = await c.request(SET_LOCALE, { locale: LOCALE, provider: 'webspeech' }, 'ConformanceSetSpeechLocale');
  // The action only publishes the request; akka-apps decides whether it applies.
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  await shown;

  const cur = await c.waitFor(USER_CURRENT, (d) => d.user_current?.[0], { operationName: 'userCurrentSubscription' });
  const locales = await c.waitFor(ACTIVE_LOCALES, (d) => Array.isArray(d.caption_activeLocales),
    { operationName: 'ConformanceActiveLocales' });
  return {
    speechLocale: cur.user_current[0].speechLocale,
    transcriptionLocales: locales.caption_activeLocales.filter((l) => l.captionType === 'AUDIO_TRANSCRIPTION').map((l) => l.locale),
  };
}

after(async () => {
  GqlClient.closeAll();
  await Promise.all(meetings.map((m) => endMeeting(m.meetingID).catch(() => {})));
});

test('with liveTranscription disabled, userSetSpeechLocale changes nothing', async (t) => {
  if (!requireSecret(t)) return;
  const r = await setSpeechLocale({ disabledFeatures: 'liveTranscription' });
  assert.notEqual(r.speechLocale, LOCALE, 'the speech locale was set');
  assert.deepEqual(r.transcriptionLocales, [], 'a transcription caption locale was added');
});

test('with liveTranscription enabled, userSetSpeechLocale sets the locale', async (t) => {
  if (!requireSecret(t)) return;
  const r = await setSpeechLocale({});
  assert.equal(r.speechLocale, LOCALE);
  assert.deepEqual(r.transcriptionLocales, [LOCALE]);
});
