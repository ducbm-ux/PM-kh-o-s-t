# Security Specification & Payload-First TDD

## 1. Data Invariants
1. **User Isolation & RBAC Integrity**: Only verified authenticated users (`email_verified == true`) can access the system. Non-admin users cannot elevate their own `role` to `'admin'` or assign themselves to unauthorized campaigns.
2. **Campaign Isolation (Master Gate)**: Every `recipient`, `sendLog`, and `reconciliation` document belongs to a parent `campaignId` whose `ownerId` or `collaboratorUids` grants access (or the caller is an Admin).
3. **Immutable Ownership & Timestamps**: `ownerId` and `createdAt` (`request.time`) are immutable after creation; `updatedAt` must equal `request.time`.
4. **No Shadow Fields or Oversized Strings**: Every document validates allowed keys via `hasOnly` / `affectedKeys().hasOnly(...)` and constrains string and array sizes.
5. **Append-Only Audit Logs**: `auditLogs` can only be created with `actorUid == request.auth.uid`; updates are denied and deletes are denied.
6. **Academic Year Integrity**: Only verified Admins can create, update, or delete `/academicYears/{yearId}`, and `academicYearId` on campaigns must match valid ID syntax without shadow fields.

## 2. The "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)
1. **Self-Admin Escalation on Create**: Creating `/users/u2` with `{ role: "admin" }` by non-bootstrap user `u2`.
2. **Role Mutation on Update**: Updating `/users/u2` by `u2` to change `role` from `"user"` to `"admin"`.
3. **Shadow Field Injection on Campaign**: Creating `/campaigns/c1` with an extra `"isOfficial": true` field.
4. **Cross-Owner Spoof on Campaign**: Creating `/campaigns/c1` by `u2` with `ownerId: "u1"`.
5. **Oversized ID Poisoning**: Creating `/campaigns/<200-char-invalid-id!>` with non-alphanumeric ID.
6. **Client Timestamp Forgery**: Creating `/campaigns/c1` with a backdated `createdAt` instead of `request.time`.
7. **Orphaned Recipient Write**: Creating `/campaigns/nonexistent/recipients/r1` where parent campaign does not exist.
8. **Cross-User Recipient Read (PII Leak)**: Reading `/campaigns/c1/recipients/r1` as non-collaborator user `u3`.
9. **Blanket List Scraping**: Listing `/users` or `/campaigns` without matching owner/collaborator/admin constraints.
10. **Audit Log Tampering**: Updating or deleting an existing `/auditLogs/log1` document.
11. **Non-Admin System Config / AcademicYear Mutation**: Updating `/systemConfig/default` or mutating `/academicYears/ny1` as a standard `'user'` role.
12. **Terminal Campaign Mutation by Non-Admin**: Updating a `'completed'` campaign's details by non-admin collaborator without admin override.
