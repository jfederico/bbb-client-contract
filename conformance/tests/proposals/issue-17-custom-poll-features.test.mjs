// Proposal: jfederico/bigbluebutton#17. A custom poll (pollCreate with pollType CUSTOM) is held to
// the meeting's disabledFeatures like any other poll: none starts when polls is disabled, and no
// custom quiz starts when quizzes is disabled. Stock BigBlueButton starts both.
//
// Each case has its own meeting: a moderator who is presenter sends pollCreate, and a second
// moderator watches the meeting's polls. The last case, a custom poll that is not a quiz with
// quizzes disabled, must start one; it shows the others would have seen a poll had one started.
// Run with `npm run test:proposals`. Needs the API secret.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { config, requireSecret } from '../../lib/env.mjs';
import { apiIndex, createMeeting, joinMeeting, endMeeting } from '../../lib/api.mjs';
import { GqlClient } from '../../lib/gql.mjs';

// How long to watch for a poll that must not start. On stock it appears within a second.
const NO_POLL_WAIT_MS = 6000;

const USER_CURRENT = `subscription userCurrentSubscription {
  user_current { userId authToken joined presenter }
}`;
const JOIN = `mutation ConformanceUserJoin($authToken: String!, $clientType: String!, $clientIsMobile: Boolean!) {
  userJoinMeeting(authToken: $authToken, clientType: $clientType, clientIsMobile: $clientIsMobile)
}`;
const POLL_CREATE = `mutation ConformancePollCreate($pollId: String!, $pollType: String!, $secretPoll: Boolean!,
  $question: String!, $multipleResponse: Boolean!, $quiz: Boolean!, $answers: [String]!, $correctAnswer: String) {
  pollCreate(pollId: $pollId, pollType: $pollType, secretPoll: $secretPoll, question: $question,
    multipleResponse: $multipleResponse, quiz: $quiz, answers: $answers, correctAnswer: $correctAnswer)
}`;
const POLLS = 'subscription ConformancePolls { poll { pollId quiz type } }';

const meetings = [];
let wsUrl;

async function connectAndJoin(user, { presenter = false } = {}) {
  const c = new GqlClient(wsUrl, { cookie: user.cookie });
  const r = await c.connectAs(user.sessionToken);
  assert.equal(r.ok, true, `connection refused: ${JSON.stringify(r.error || r.closed)}`);
  const cur = await c.waitFor(USER_CURRENT, (d) => d.user_current?.[0]?.authToken, { operationName: 'userCurrentSubscription' });
  const res = await c.request(JOIN, { authToken: cur.user_current[0].authToken, clientType: 'conformance', clientIsMobile: false },
    'ConformanceUserJoin');
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  await c.waitFor(USER_CURRENT, (d) => d.user_current?.[0]?.joined === true && (!presenter || d.user_current[0].presenter === true),
    { operationName: 'userCurrentSubscription' });
  return c;
}

// A meeting with the given disabledFeatures: its presenter sends a custom poll, a second moderator
// watches the polls. Returns whether a poll started, and its quiz flag.
async function customPoll(disabledFeatures, quiz) {
  if (!wsUrl) wsUrl = (await apiIndex()).data.graphqlWebsocketUrl.replace(/^http/, 'ws');
  const meeting = await createMeeting({ disabledFeatures });
  meetings.push(meeting);
  const presenter = await connectAndJoin(await joinMeeting(meeting.meetingID, { fullName: 'Presenter', role: 'MODERATOR' }),
    { presenter: true });
  const observer = await connectAndJoin(await joinMeeting(meeting.meetingID, { fullName: 'Observer', role: 'MODERATOR' }));

  const started = observer.waitFor(POLLS, (d) => d.poll?.length > 0,
    { operationName: 'ConformancePolls', timeoutMs: NO_POLL_WAIT_MS }).then((d) => d.poll[0], () => null);
  const res = await presenter.request(POLL_CREATE, {
    pollId: `conformance-${Date.now()}`, pollType: 'CUSTOM', secretPoll: false, question: 'Which one?',
    multipleResponse: false, quiz, answers: ['A', 'B'], correctAnswer: quiz ? 'A' : undefined,
  }, 'ConformancePollCreate');
  // The action only publishes the request; akka-apps decides whether a poll starts.
  assert.equal(res.errors, undefined, JSON.stringify(res.errors));
  return started;
}

after(async () => {
  GqlClient.closeAll();
  await Promise.all(meetings.map((m) => endMeeting(m.meetingID).catch(() => {})));
});

test('with polls disabled, a custom poll does not start', async (t) => {
  if (!requireSecret(t)) return;
  const poll = await customPoll('polls', false);
  assert.equal(poll, null, `a custom poll started: ${JSON.stringify(poll)}`);
});

test('with quizzes disabled, a custom quiz does not start', async (t) => {
  if (!requireSecret(t)) return;
  const poll = await customPoll('quizzes', true);
  assert.equal(poll, null, `a custom quiz started: ${JSON.stringify(poll)}`);
});

test('with quizzes disabled, a custom poll that is not a quiz still starts', async (t) => {
  if (!requireSecret(t)) return;
  const poll = await customPoll('quizzes', false);
  assert.ok(poll, 'no poll started');
  assert.equal(poll.quiz, false);
});
