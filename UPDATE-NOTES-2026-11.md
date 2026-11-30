# Nov 2026 update: what changed and how to deploy

Run from the project root (illuminate-pto), in the same terminal/AWS profile you used for the original deploy (us-east-1).

1. Deploy backend + frontend as before (CDK deploy, build, s3 sync, cloudfront invalidation: see DEPLOY.md / deploy.sh).
2. IMMEDIATELY run the migration (the new API reads the `active` column, so do this right after the CDK deploy):
       cd backend
       node db/invoke-migration.js --file migrate-2026-11
   It is safe to run twice.
3. Cognito (nothing below sends email):
       aws cognito-idp admin-disable-user --user-pool-id <POOL> --username jrosario@illuminate.net
       aws cognito-idp admin-disable-user --user-pool-id <POOL> --username notanez@illuminate.net
       aws cognito-idp admin-create-user --user-pool-id <POOL> --username jtucker@illuminate.net --user-attributes Name=email,Value=jtucker@illuminate.net Name=email_verified,Value=true --message-action SUPPRESS
       aws cognito-idp admin-add-user-to-group --user-pool-id <POOL> --username jtucker@illuminate.net --group-name employee
   Then link his sub:  UPDATE users SET cognito_sub = '<his sub>' WHERE email = 'jtucker@illuminate.net';
   Set his password only when you are ready for him to sign in.
4. Confirmed (already in migrate-2026-11.sql):
   - Maria reports to Carly.
   - End dates: Nathanael 2026-09-09, Janiel 2026-09-04.
   - Jesse's manager is Carly.
   - Juan Carlos Pinedo: hire 2006-12-15, rate 5.00, 15 vacation days.
   After the migration Carly will see 7 people: herself plus 6 direct reports
   (William, Farheen, Maria, Daniel, Sarah, Jesse).
   Still placeholders: Jesse's email, team ('Unassigned') and accrual rate (3.33).

Not done yet (needs decisions / must be done before Jan 1, 2027): year reset + vacation rollover (Part B), PDF storage, email notifications.
