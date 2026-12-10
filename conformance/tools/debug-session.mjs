// Step-by-step trace of the session flow, for debugging the suite. Prints no secrets.
import { apiIndex, createMeeting, joinMeeting, endMeeting, apiCall } from '../lib/api.mjs';
import { GqlClient, withTimeout } from '../lib/gql.mjs';

const step = (m) => console.log(new Date().toISOString().slice(11, 23), m);
let meeting;
try {
  const { data } = await withTimeout(apiIndex(), 10000, 'index');
  const wsUrl = data.graphqlWebsocketUrl.replace(/^http/, 'ws');
  step(`ws url ${wsUrl}`);
  meeting = await withTimeout(createMeeting(), 15000, 'create');
  step(`created ${meeting.meetingID}`);
  const mod = await withTimeout(joinMeeting(meeting.meetingID, { fullName: 'Debug Mod', role: 'MODERATOR' }), 15000, 'join');
  step(`joined: token ${mod.sessionToken ? 'yes' : 'no'}, auth ${mod.authToken ? 'yes' : 'no'}, guest ${mod.guestStatus}, cookies [${mod.cookie.split('; ').map((c) => c.split('=')[0]).join(', ')}]`);
  const c = new GqlClient(wsUrl, { cookie: mod.cookie });
  const r = await withTimeout(c.connectAs(mod.sessionToken), 15000, 'connect');
  step(`connect: ${JSON.stringify({ ok: r.ok, closed: r.closed, error: r.error })}`);
  if (r.ok) {
    const sub = c.waitFor('subscription userCurrentSubscription { user_current { userId authToken joined guestStatus } }',
      (d) => { step(`user_current: ${JSON.stringify(d.user_current?.map((u) => ({ ...u, authToken: u.authToken ? 'set' : null })))}`); return d.user_current?.[0]?.authToken; },
      { operationName: 'userCurrentSubscription', timeoutMs: 15000 });
    await sub;
    step(`messages so far: ${c.messages.map((m) => m.type).join(',')}`);
  }
  c.close();
} catch (e) {
  step(`ERROR ${e.message}`);
} finally {
  if (meeting) {
    const e = await apiCall('end', { meetingID: meeting.meetingID });
    step(`end: ${e.returncode}`);
  }
  // List leftover conformance meetings from earlier runs and end them.
  const all = await apiCall('getMeetings');
  const ids = [...all.body.matchAll(/<meetingID>(conformance-[^<]+)<\/meetingID>/g)].map((m) => m[1]);
  for (const id of ids) step(`ending leftover ${id}: ${(await endMeeting(id)).returncode}`);
  process.exit(0);
}
