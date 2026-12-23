-- 🎁 Invite friends pays in free days (2026-12-24): the days added to the
-- inviter's license for a friend's purchase (referral_rewards.status 'days'),
-- and the friend's first name for the inviter's list in the app.
ALTER TABLE referral_rewards ADD COLUMN days INTEGER;
ALTER TABLE referrals ADD COLUMN friend_name TEXT;
