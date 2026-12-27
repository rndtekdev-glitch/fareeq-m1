-- Migration 008: staff now sign in as real Salla users, so nobody can answer as the old
-- shared demo account. Put its open conversations back in the queue for anyone to claim.
UPDATE handoffs
SET status = 'pending', claimed_by = NULL, claimed_at = NULL, updated_at = now()
WHERE status = 'assigned' AND claimed_by = 'merchant@demo.com';
