-- Remove leftover mail/search/sweep rows belonging to accounts deleted in
-- earlier versions (SQLite ON DELETE CASCADE does not invoke AFTER DELETE
-- triggers unless recursive_triggers is ON, which could leave deleted email
-- text in messages_fts; sweep_runs.account_id uses ON DELETE SET NULL).
DELETE FROM messages_fts
WHERE account_id NOT IN (SELECT id FROM accounts)
   OR message_id NOT IN (SELECT id FROM messages);

DELETE FROM messages
WHERE account_id NOT IN (SELECT id FROM accounts);

DELETE FROM threads
WHERE account_id NOT IN (SELECT id FROM accounts);

DELETE FROM labels
WHERE account_id NOT IN (SELECT id FROM accounts);

DELETE FROM sweep_run_items
WHERE account_id NOT IN (SELECT id FROM accounts);

DELETE FROM sweep_runs
WHERE account_id IS NOT NULL
  AND account_id NOT IN (SELECT id FROM accounts);
