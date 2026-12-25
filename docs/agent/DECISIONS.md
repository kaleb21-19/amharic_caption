# DECISIONS — the owner decided these (do not re-propose without asking)

Add a line (with the date) when the owner decides something. Keep < 60 lines.

## Product
- 2026-11-21 (owner, after testing 1.94.19–1.94.21): ROLL BACK all MOGRT work — restore the panel exactly as it was before 1.94.19 (old caption styles + Templates group + Customize), remove the bundled .mogrt files and the editable-MOGRT strip. Do not re-add templates, MOGRT chips or automatic panel→template text-setting without a new explicit owner decision.
- 2026-12-13 (owner): Premiere cannot let customers edit our styled captions, so the PANEL is their editor: select a caption on the timeline -> its text, size, place and colours in the panel, drawn on the timeline by themselves (This caption / All captions). No MOGRT.
- No model training / fine-tuning. Improve with decoding, rules, word lists (measured).
- Nothing may slow transcription. Time every engine change.
- Afaan Oromo is NOT released (tested 2026-10, friend: not accurate). Branch feature/oromo is parked.
- Other languages only as an optional download, measured first, Amharic untouched.
- No find & replace / search box in the review. Fix a word -> "Change all (N)" / "Always fix".
- Speaker marks were removed on purpose in 1.10.14 (owner request). Do not re-add without asking.
- No next/previous navigation buttons in the review (owner rejected; the orange marks are enough).
- Amharic TTS: free models (e.g. MMS) are non-commercial — do not ship them. A sample clip must be the owner's own recording.
- Nothing persistent above the caption list; hints hide after use.
- Actions the editor needs while editing a caption must be VISIBLE next to it, not only in the ⋯ menu (owner could not find ★ there, 2026-10-17).
- Update experience (2026-10-14): a "What's new" card on the first open after a version change — once per version, never on a first install; ✕ closes it, and "Try it" goes to the review's style strip (before the review exists the card itself says what to do first for a few seconds); the update banner says what the update brings + that the license stays and opens the website's download section (not the new-user install steps); the footer has a pressable "Check for updates".
- Customize starts closed for every caption (2026-10-13). Preview = caption strip only.
- Per-client word lists (2026-10-15): one 👤 list per client, in a local file on the editor's computer only (never uploaded). A client's words apply only in that client's videos — the client is auto-picked from the project's own name (the clip or video file name, or the sequence name for a Work Area / Whole edit run; a name the editor never chose, like Premiere's "Sequence 01", links nothing), never guessed from the last-used one (so one client's spelling cannot land in another client's video). A client rule beats the machine 🧠 rule for the same word; client fixes never enter the machine memory. Lists can be exported/imported as .txt or .json to share.
- Fonts must be free for commercial use (OFL). Abyssinica SIL ships unmodified (Reserved Font Name).
- Never ship third-party videos or faces (thumbnails, demos, promo videos): neutral backgrounds.
- 2026-10-22 (owner): caption looks become a real TEMPLATE system - a look is data (font, size, colours, outline, shadow, glow, box, gradient, mode, how the spoken word is marked, motion) and one renderer draws every template. The 18 old styles keep their own code (byte-identical output, checked). The panel shows the 13 new templates in their own "Templates" group; every template is customizable like a style. The owner checks the looks on his own PC before the release (the gallery + a test runtime of junctions, not a change to his installed product).

## Money
- Prices (2026-12-09): 1 month ETB 500, 3 months ETB 1,200, 1 year ETB 2,500. The year deducts only the latest months payment, within 14 days.
- Free trial (2026-12-25): 7 days free, everything open, no tag, starting with the first caption; one per computer; hidden 10-hour limit; Telegram only connects. A switch in the bot (setting `trial_week`, 🎁 Trial users) turns it on; until then 30 minutes as before. People who tried it before get the same 7 days as the Genna gift (once per computer), which replaces the Genna gift box.
- Genna (2026-12-25): no random gift box; the Genna gift is the same 7 full days, for people who tried before.
- Payment: bank transfer through the bot only. No Telebirr / Chapa for now.
- Partners (2026-12-09): owner-controlled; reward / buyer discount: 1 month 100 / 50, 3 months 200 / 100, 1 year 300 / 200. Discount = first purchase, once per computer.
- Buyer referrals: OFF by default.

## Community / marketing
- No public jobs channel; jobs only in the group's Editing Jobs topic.
- 2026-12-14 (owner): the Telegram group @AmharicCaptionsPro is about Amharic captions ONLY. The editing-jobs feed is off (no jobs topic, no job channels in wrangler.toml); do not add jobs, editing work or other side content back. It is ONE plain group, no topics: the owner posts, members discuss. (2026-12-20, owner: members can NOT write any more; only the owner posts, questions go to @AmharicCaptionPro in private.)
- Never post, message customers, broadcast or publish in the owner's name: prepare the text, the owner sends.
- Customer texts: Amharic first, then English; polite form (እርስዎ) in product texts and promo videos.

## Process
- The owner merges every PR. Never push to main.
- The owner merges a PR as soon as it exists: after giving a PR link, that version counts as published.
  Any later change = new branch + new version.
- Migrations: `npm run migrate` BEFORE `npm run deploy`.
- 2026-10-18: ✂ text cuts are written in the caption text as ~word~ (like ★ = *word*); every output strips the marks and KEEPS the words until the editor actually cuts them from the video.
- 2026-10-18 (owner): the desktop app is "Amharic Captions Studio"; same license/price as the panel for now; weak PCs: do our best (GPU encoders, export time estimate, light preview) rather than block. Quick mode (drop -> Save SRT) stays.
