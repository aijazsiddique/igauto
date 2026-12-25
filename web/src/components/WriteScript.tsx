import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAccounts } from '../lib/account';
import { Field, Modal, Spinner, useToast } from './ui';

/** Ask the AI for Reel hooks + script from 1-10 competitor outlier posts. */
export function WriteScriptModal({ postIds, open, onClose }: { postIds: string[]; open: boolean; onClose: () => void }) {
  const { accounts, accountId } = useAccounts();
  const qc = useQueryClient();
  const toast = useToast();
  const nav = useNavigate();
  const { data: prov } = useQuery({ queryKey: ['ai-providers'], queryFn: () => api.get<any>('/ai/providers'), enabled: open });
  const [account, setAccount] = useState(accountId || accounts[0]?.id || '');
  const [notes, setNotes] = useState('');
  const [providerId, setProviderId] = useState('');
  const [model, setModel] = useState('');
  const providers: any[] = prov?.providers ?? [];
  const acct = accounts.find((a) => a.id === account) as any;
  const go = useMutation({
    mutationFn: () => api.post('/ideas/generate', { post_ids: postIds, account_id: account || null, notes, provider_id: providerId || null, model: model.trim() || undefined }),
    onSuccess: (rows: any[]) => {
      qc.invalidateQueries({ queryKey: ['ideas'] });
      toast.ok(rows.length > 1 ? `Writing ${rows.length} scripts…` : 'Writing the script…');
      onClose();
      nav('/scripts');
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={postIds.length > 1 ? `Write ${postIds.length} Reel scripts` : 'Write a Reel script'}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn-accent" disabled={go.isPending || !providers.length} onClick={() => go.mutate()}>{go.isPending && <Spinner />} Write</button>
        </>
      }
    >
      {prov && !providers.length ? (
        <p className="text-sm">Add an AI provider in Settings › AI providers first.</p>
      ) : (
        <>
          <p className="text-sm text-muted mb-4">The AI studies why the post did so well (from its caption and numbers; Instagram does not give the video) and writes an original Reel for your account: 5 hooks, a beat-by-beat script, caption and hashtags.</p>
          <Field label="For which of your accounts" hint={acct?.brand_notes ? 'Uses the account notes from the Accounts page.' : 'Tip: describe the account (audience, style, what you sell) on the Accounts page for better scripts.'}>
            <select className="input" value={account} onChange={(e) => setAccount(e.target.value)}>
              <option value="">No account</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>@{a.username}</option>)}
            </select>
          </Field>
          <Field label="Notes (optional)">
            <textarea className="input" rows={3} maxLength={2000} placeholder="e.g. faceless, text on screen only; mention our $9 planner" value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="AI provider">
              <select className="input" value={providerId} onChange={(e) => setProviderId(e.target.value)}>
                <option value="">Default</option>
                {providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
            <Field label="Model" hint="Empty = provider default">
              <input className="input font-mono text-xs" value={model} onChange={(e) => setModel(e.target.value)} />
            </Field>
          </div>
        </>
      )}
    </Modal>
  );
}
