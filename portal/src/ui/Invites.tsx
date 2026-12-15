/**
 * People added before they had a niltv.com account. They got an email to
 * create one there; their first portal sign-in with that address lets them in
 * with the role staff picked. Team lists staff and admin invites, Guests the
 * guest ones.
 */
import { type MemberInvite, type MemberListResponse, type PortalRole } from "@niltv/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type MemberAddResult, api, errorText } from "../api";
import { ROLE_LABELS } from "../lib/format";
import { formatSeen } from "../lib/time";
import { qk } from "../queries";
import { ErrorNote } from "./bits";
import { useMe } from "./me";
import { useToast } from "./Toast";

/** After Add: put the new member in the list, or say the invite went out. */
export function useAfterAdd(memberToast: (name: string, role: PortalRole) => string) {
  const qc = useQueryClient();
  const toast = useToast();
  return (result: MemberAddResult) => {
    if (result.kind === "member") {
      const { member } = result;
      qc.setQueryData<MemberListResponse>(qk.members, (old) =>
        old ? { members: [...old.members.filter((m) => m.sub !== member.sub), member] } : old,
      );
      void qc.invalidateQueries({ queryKey: qk.members });
      toast(memberToast(member.name, member.role));
      return;
    }
    void qc.invalidateQueries({ queryKey: qk.invites });
    toast(`${result.invite.email} has no niltv.com account yet. We emailed them a link to make one.`);
  };
}

export function PendingInvites({ roles, title }: { roles: readonly PortalRole[]; title: string }) {
  const invites = useQuery({ queryKey: qk.invites, queryFn: api.invites, select: (r) => r.invites });
  const shown = (invites.data ?? []).filter((i) => roles.includes(i.role));
  if (invites.isPending || (!invites.error && shown.length === 0)) return null;
  return (
    <section className="invites" aria-labelledby="invites-h">
      <div className="bar">
        <h2 id="invites-h">{title}</h2>
      </div>
      <p className="note">
        No niltv.com account yet. Each got an email with a link to make one. They join the first time they sign in with
        that address.
      </p>
      <ErrorNote error={invites.error} onRetry={() => void invites.refetch()} />
      {shown.length ? (
        <div className="tablewrap">
          <table className="roster">
            <thead>
              <tr>
                <th scope="col">Email</th>
                <th scope="col">Joins as</th>
                <th scope="col">Invited</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((invite) => (
                <InviteRow key={invite.email} invite={invite} />
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

function InviteRow({ invite }: { invite: MemberInvite }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { zone } = useMe();
  const resend = useMutation({
    mutationFn: () => api.resendInvite(invite.email),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.invites });
      toast(`Sent the invite to ${invite.email} again.`);
    },
    onError: (err) => toast(errorText(err)),
  });
  const cancel = useMutation({
    mutationFn: () => api.cancelInvite(invite.email),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.invites });
      toast(`Cancelled the invite for ${invite.email}.`);
    },
    onError: (err) => toast(errorText(err)),
  });
  const busy = resend.isPending || cancel.isPending;
  return (
    <tr>
      <td data-label="Email">
        <b>{invite.name ?? invite.email}</b>
        {invite.name ? <div className="muted">{invite.email}</div> : null}
      </td>
      <td data-label="Joins as">{ROLE_LABELS[invite.role]}</td>
      <td className="num" data-label="Invited">
        {formatSeen(invite.sentAt ?? invite.invitedAt, zone)}
        {invite.invitedByName ? <div className="muted">by {invite.invitedByName}</div> : null}
      </td>
      <td>
        <div className="row">
          <button
            type="button"
            className="btn ghost sm"
            disabled={busy}
            aria-label={`Send the invite to ${invite.email} again`}
            onClick={() => resend.mutate()}
          >
            Resend
          </button>
          <button
            type="button"
            className="btn danger sm"
            disabled={busy}
            aria-label={`Cancel the invite for ${invite.email}`}
            onClick={() => cancel.mutate()}
          >
            Cancel invite
          </button>
        </div>
      </td>
    </tr>
  );
}
