// Send signed fake Instagram webhooks to the local instance
import crypto from 'node:crypto';
const B = 'http://localhost:3100';
const SECRET = 'abcdef0123456789abcdef0123456789';
const IG = '17841400000000001';
async function hook(payload) {
  const body = JSON.stringify(payload);
  const sig = 'sha256=' + crypto.createHmac('sha256', SECRET).update(body).digest('hex');
  const r = await fetch(B + '/webhooks/instagram', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig } });
  if (r.status !== 200) throw new Error('webhook ' + r.status);
}
const now = () => Date.now();
const kind = process.argv[2] ?? 'all';
if (kind === 'all' || kind === 'comment') {
  await hook({ object: 'instagram', entry: [{ id: IG, time: now(), changes: [{ field: 'comments', value: { from: { id: '5001', username: 'sara.saves' }, media: { id: 'media_1' }, id: 'cmt_' + now(), text: 'LINK please 🙏' } }] }] });
}
if (kind === 'all' || kind === 'dm') {
  for (const [id, text] of [['5002', 'hi! how much is the budget planner?'], ['5003', 'do you ship to Qatar?'], ['5001', 'thanks!']]) {
    await hook({ object: 'instagram', entry: [{ id: IG, time: now(), messaging: [{ sender: { id }, recipient: { id: IG }, timestamp: now(), message: { mid: 'm_' + id + '_' + now(), text } }] }] });
  }
}
if (kind === 'all' || kind === 'mention') {
  await hook({ object: 'instagram', entry: [{ id: IG, time: now(), messaging: [{ sender: { id: '5004' }, recipient: { id: IG }, timestamp: now(), message: { mid: 'sm_' + now(), attachments: [{ type: 'story_mention', payload: { url: 'https://picsum.photos/300/500' } }] } }] }] });
}
console.log('sent', kind);
