import Link from "next/link";
import Tx from "@/components/Tx";
import {
  BOT_URL, CONTACT_URL, ACCT_NAME, ACCOUNTS_LABEL, PRICE, PRICE_AM, LEGAL_EFFECTIVE, LEGAL_VERSION,
} from "@/lib/site";

export const metadata = {
  title: "ህጋዊ ውሎች · License, Privacy & Refund — Amharic Captions Pro",
  description:
    "End User License Agreement, privacy policy and refund policy for Amharic Captions Pro. ETB 2,500 for 1 year (or 1 or 3 months), local transcription, 14-day refund if it does not work.",
};

export default function LegalPage() {
  return (
    <>
      <section className="page-hero">
        <div className="container">
          <h1><Tx am="ፈቃድ፣ ግላዊነት እና ተመላሽ ገንዘብ።" en="License, privacy & refunds." /></h1>
          <p className="hero-sub l-en" lang="en">
            The short version: local transcription, one license per computer, and a clear
            money-back path if it does not work on your setup. The full terms are below.
          </p>
        </div>
      </section>

      <section className="section">
        <div className="container legal">
          <div className="legal-summary l-am" lang="am">
            <strong>ማሳሰቢያ፦ ከታች ያሉት ሙሉ ውሎች በእንግሊዝኛ ናቸው፤ የሚጸናውም የእንግሊዝኛው ቅጂ ነው። ዋና ዋና ነጥቦቹ በአጭሩ፦</strong>
            <ul>
              <li>ፈቃዱ ለአንድ ኮምፒውተር ነው። 1 ዓመት {PRICE_AM}፣ 1 ወር (500 ብር) ወይም 3 ወር (1,200 ብር)። ፕላኖቹ በራሳቸው አይታደሱም — ሲያበቁ ይቆማሉ። ከኖቬምበር 27፣ 2026 በፊት «ለዘለቄታው» የተገዙ ፈቃዶች ለዘለቄታው እንደሆኑ ይቀጥላሉ።</li>
              <li>ከመግዛትዎ በፊት በቴሌግራም ቦታችን 30 ደቂቃ ነጻ ሙከራ ይቀበላሉ (አንድ ጊዜ ለአንድ የቴሌግራም መለያና ለአንድ ኮምፒውተር)።</li>
              <li>ቪዲዮዎ፣ ድምፅዎና ካፕሽኖችዎ ከኮምፒውተርዎ አይወጡም። ወደ ሰርቨራችን የሚላከው ለፈቃድና ለነጻ ሙከራው የሚያስፈልግ ትንሽ መረጃ (የማሽን መለያ፣ ቁልፍ፣ የፕሮግራሙ ስሪት) ብቻ ነው።</li>
              <li>ቁልፉን ማጋራት፣ እንደገና መሸጥ ወይም በብዙ ኮምፒውተሮች ላይ መጠቀም አይፈቀድም።</li>
              <li>ካፕሽኖቹ ረቂቅ ናቸው፤ ከማተምዎ በፊት መገምገምና ማስተካከል የእርስዎ ኃላፊነት ነው።</li>
              <li>ፕሮግራሙ በኮምፒውተርዎ ላይ ካልሰራና ልናስተካክለው ካልቻልን፣ በገዙ በ14 ቀን ውስጥ ከጠየቁ ሙሉ ገንዘብዎ ይመለሳል።</li>
              <li>መረጃዎ እንዲሰረዝ በቴሌግራም <a href={CONTACT_URL} target="_blank" rel="noopener">@AmharicCaptionPro</a> ላይ መጠየቅ ይችላሉ።</li>
              <li>የግብዣ ፕሮግራም ሲኖር፦ ጓደኛዎ በሊንክዎ ሲገዛ ነጻ ቀናት በፈቃድዎ ላይ ይጨመራሉ፤ ፈቃድዎ ማብቂያ ከሌለው ለሌላ ሰው የሚሰጡት የስጦታ ኮድ ይደርስዎታል። ፕሮግራሙ በማንኛውም ጊዜ ሊቀየር ወይም ሊቆም ይችላል፤ ቀደም ብሎ የተገኘ ሽልማት ግን ይሰጣል።</li>
            </ul>
          </div>
          <div className="legal-toc">
            <a href="#eula">End User License Agreement</a>
            <a href="#privacy">Privacy policy</a>
            <a href="#refund">Refund policy</a>
            <a href="#referral">Referral programme</a>
          </div>

          <h2 id="eula">End User License Agreement (EULA)</h2>
          <p><em>Effective: {LEGAL_EFFECTIVE} · Version {LEGAL_VERSION}</em></p>
          <p>
            By installing, running, or otherwise using Amharic Captions Pro
            ("the Software"), you agree to this End User License Agreement with
            {ACCT_NAME} ("the Licensor").
          </p>

          <h3>1. Grant of license</h3>
          <p>
            The Licensor grants you a non-exclusive, non-transferable, personal
            right to install and use the Software on a single licensed installation, subject
            to the terms below. You choose the term when you buy: 1 year ({PRICE}),
            1 month (ETB 500) or 3 months (ETB 1,200). A license ends 365, 30 or 90
            days after your payment is approved (a renewal adds to the current
            end); it never renews or charges by itself. When you buy the year
            within 14 days of paying for a 1- or 3-month plan, that payment is
            deducted and the year starts on approval. Monthly plans bought before
            12 December 2026 keep the earlier rule (all monthly payments since
            your last yearly purchase, at least ETB 500 to pay) until 10 January
            2027; 2-month plans already sold run their full 60 days. Licenses sold as &quot;Forever&quot; before
            27 November 2026 remain valid without an end date. If the seller
            explicitly issues a dated key before approval, that disclosed expiry applies.
          </p>

          <h3>2. License boundary</h3>
          <p>
            Each license key is bound to a random installation identifier stored
            in your user profile. This is a file-bound license, not a hardware
            attestation or TPM-backed lock. Do not copy the identity/license
            files or share them with another person. A second licensed
            installation requires a second key.
          </p>

          <h3>3. Free trial</h3>
          <p>
            Before buying you may get free minutes of transcription (30
            minutes unless we announce otherwise) from our Telegram bot, so you
            can test the Software on your own videos. One free trial per
            Telegram account and per computer; minutes are counted by the
            length of the audio, and a longer video is transcribed only up to
            the minutes left. We may pause or change the free trial, and refuse
            it where we see abuse. No card is needed.
          </p>

          <h3>4. Restrictions</h3>
          <p>You may not, and may not allow others to:</p>
          <ul>
            <li>redistribute, resell, sub-license, rent or lend the Software, its installer, or a recycled license key;</li>
            <li>copy, modify, reverse engineer, decompile or disassemble the Software (except as allowed by law);</li>
            <li>use unauthorized or forged keys, or share one key across several computers (see §5).</li>
          </ul>

          <h3>5. Deactivation</h3>
          <p>
            The Licensor may refuse or revoke a license key if it was obtained
            or used improperly — for example fraud, a chargeback, a refund
            abuse, or a key repeatedly used across installations. Revocation is
            communicated to the key holder by Telegram. Online checks can
            enforce revocation; an already-issued offline lease may remain
            usable until the client next contacts the license server.
            Legitimate keys are not revoked.
          </p>

          <h3>6. Transcription accuracy</h3>
          <p>
            Transcription is produced on your machine by speech-recognition
            models. Accuracy depends on audio quality, speaker, accent,
            background noise, music and reverberation, and captions may
            require substantial correction. Transcripts are drafts: you are
            responsible for reviewing and correcting every caption before
            publishing.
          </p>

          <h3>7. No warranty</h3>
          <p>
            The Software is provided "as is" and "as available" without
            warranty of any kind, express or implied, including merchantability
            or fitness for a particular purpose. The Licensor does not warrant
            that the Software will be uninterrupted, error-free, or produce
            captions without defects.
          </p>

          <h3>8. Limitation of liability</h3>
          <p>
            To the maximum extent permitted by law, the Licensor shall not be
            liable for any indirect, incidental, special or consequential
            damages, including lost profits or lost data, arising from the use
            of the Software. This applies even if the Licensor was advised of
            the possibility of such damages.
          </p>

          <h3>9. Taxes and payment</h3>
          <p>
            Payment is made by bank transfer to {ACCT_NAME} ({ACCOUNTS_LABEL}).
            Only keys delivered through the official channel (
            <a href={BOT_URL} target="_blank" rel="noopener">@AmharicCaptionsBot</a>) are
            recognized by the Software. Never pay anyone presenting other
            accounts; the official accounts above never change without a public
            notice on this website.
          </p>

          <h3>10. Governing law</h3>
          <p>
            This agreement is governed by the laws of the Federal Democratic
            Republic of Ethiopia. Contact for any question: Telegram{" "}
            <a href={CONTACT_URL} target="_blank" rel="noopener">@AmharicCaptionPro</a>.
          </p>

          <h2 id="privacy">Privacy policy</h2>
          <p><em>Effective: {LEGAL_EFFECTIVE} · Version {LEGAL_VERSION}</em></p>

          <h3>What transcription never does</h3>
          <p>
            All speech recognition, language correction and
            caption placement happen entirely on your own computer. Your audio,
            video, footage, transcripts, project files and captions{" "}
            <strong>never leave your machine</strong> and are never uploaded to
            any server. You do not need internet to transcribe.
          </p>

          <h3>What the Software does send</h3>
          <ul>
            <li>
              <strong>License activation.</strong> When you activate a key, the
              Software sends your Machine ID and the key to the license server
              to confirm the key belongs to this installation. The server also
              re-derives the key&rsquo;s cryptographic signature — this is how
              forged or stolen keys are rejected. The license is file-bound,
              not a hardware attestation; do not share the identity/license files.
              Since version 1.10.1 each license check also sends a short
              computer fingerprint (an 8-character code calculated from your
              user name, home folder and operating system — the name itself is
              never sent). It lets the server tell one buyer whose internet
              address changes from a license copied to other computers. Since
              1.10.4 the same code is sent with free-trial requests, so free
              trials belong to the computer and do not come back when the
              Machine ID file is deleted.
            </li>
            <li>
              <strong>Usage beacon.</strong> When the panel opens, it may send
              your application version, a pseudonymous Machine ID, origin, and
              network source information to the license server. It is used to
              count installs, detect abuse, and support version diagnostics. It
              does not contain audio, text, or transcripts. Telemetry retention
              is bounded separately from license records.
            </li>
            <li>
              <strong>Anonymous step counts.</strong> Since version 1.10.2 the
              Software reports a few fixed steps — for example &ldquo;opened&rdquo;,
              &ldquo;model download failed&rdquo;, &ldquo;pressed Make captions&rdquo;
              or the type of an error — at most once per computer per day, with
              the app, operating system and version. No Machine ID, name,
              audio or text is sent with them, and the server keeps only daily
              totals per country (no IP address), for 120 days. They show where
              people get stuck so it can be fixed.
            </li>
            <li>
              <strong>Free trial (1.10.7+).</strong> When you take the free
              minutes in our Telegram bot, your Telegram account (its numeric
              ID and @username or first name) is linked to your Machine ID and
              computer fingerprint, so each account and computer gets one
              trial; we may send you one message when the minutes are used up.
              Each free job reports the length of its audio in seconds (never
              the audio itself). Trial records may be retained as pseudonymous
              abuse-prevention records.
            </li>
            <li>
              <strong>Problem report (1.10.11+).</strong> Only when you press
              “Send problem report” after a failed run, the program sends the
              error, the last lines of its log (your home folder, license keys
              and tickets removed), the program version, your operating system,
              memory and processor count, and your Machine ID to our server,
              which forwards it to us so we can fix the problem. No video,
              audio or captions are sent, and the report is not stored.
            </li>
            <li>
              <strong>Feedback (1.10.12+).</strong> When you send a message with
              “💡 Ideas”, it goes to us with your Machine ID, the program
              version, whether you are licensed or on the free trial, and the
              Telegram username you typed (optional), so we can reply. It is
              not stored on our server.
            </li>
            <li>
              <strong>Support chat in the Telegram app.</strong> Messages and
              pictures you send us in the support chat of our Telegram app, and
              our replies, are stored with your Telegram account ID so both
              sides can read the conversation. Ask us to delete them at any time.
            </li>
          </ul>

          <h3>What is stored and where</h3>
          <p>
            License data lives on Cloudflare&rsquo;s platform (Workers + D1
            database): Machine ID, license key, order record (name/nickname,
            account used, amount), Telegram account identifiers, and source
            IPs for fraud detection. Order history, webhook idempotency records,
            and short-lived telemetry are pruned separately; license and
            trial-abuse records may be retained while needed to support or
            protect an active license. A minimal sales record (order number,
            date, amount and Machine ID — no screenshot, name or Telegram
            account) is kept for accounting. If you take part in the referral
            programme, we also store who invited whom (Telegram account ids),
            the rewards, and the payout account you enter (bank, account number
            and name) so rewards can be paid. We do not sell your data. Service
            providers include Cloudflare, our website hosts, and Telegram
            (ordering and support).
          </p>

          <h3>Local identity storage</h3>
          <p>
            Your Machine ID is stored in a small file in your user profile and
            in the panel&rsquo;s local storage; it is a random installation
            identifier. A hashed fingerprint of your username, home-directory
            path, and platform is stored locally to help detect a copied
            profile. That fingerprint is not sent to any server and never
            leaves your machine.
          </p>

          <h3>Deletion &amp; your rights</h3>
          <p>
            You may request deletion or correction of your license/order record
            at any time by messaging{" "}
            <a href={CONTACT_URL} target="_blank" rel="noopener">@AmharicCaptionPro</a> on
            Telegram. Removing your data deactivates the associated license key.
          </p>

          <h2 id="refund">Refund policy</h2>
          <p><em>Effective: {LEGAL_EFFECTIVE} · Version {LEGAL_VERSION}</em></p>
          <h3>Digital goods — replacement first</h3>
          <p>
            The product is a digital license key delivered by bot after
            payment, so it is generally a final sale. That said, we stand behind
            it:
          </p>
          <ul>
            <li>
              <strong>14-day money-back.</strong> If the Software does not work
              on your machine (key fails activation, panel will not load, or a
              supported Premiere version is not recognized) and we cannot
              resolve it within a reasonable time, you get a full refund. Ask
              within 14 days of purchase on{" "}
              <a href={CONTACT_URL} target="_blank" rel="noopener">@AmharicCaptionPro</a>,
              quoting your order.
            </li>
            <li>
              <strong>Refunds are paid by the same payment method and to the
              same account the payment came from.</strong> A refunded key is
              permanently deactivated.
            </li>
            <li>
              <strong>Not covered:</strong> captions rejected for accuracy on
              extreme audio quality (see EULA §6), lost or reused keys, keys
              bought from resellers or unofficial channels, or remorse after
              successful installation.
            </li>
          </ul>
          <p>
            Questions? Message{" "}
            <a href={CONTACT_URL} target="_blank" rel="noopener">@AmharicCaptionPro</a>,
            or read the{" "}
            <Link href="/#faq">FAQ</Link>.
          </p>

          <h2 id="referral">Referral programme</h2>
          <p><em>Effective: {LEGAL_EFFECTIVE} · Version {LEGAL_VERSION}</em></p>
          <ul>
            <li>
              The programme runs only while it is switched on. The current
              friend discount and reward are shown in the bot (<code>/invite</code>).
              We may change the amounts or end the programme at any time; a
              change never affects an order that was already placed.
            </li>
            <li>
              Only customers with an active license receive a personal link.
              The first link a new customer opens decides who referred them.
              Existing customers, your own link and your own computer do not
              qualify.
            </li>
            <li>
              A reward is earned when the referred customer&rsquo;s payment is
              approved. It is free license time, added to your own license
              (currently 30 days when the friend buys 1 year, 14 days for 3
              months and 7 days for 1 month). If your license has no end date,
              you get a gift code for the same number of days to give to
              another person. These rewards cannot be exchanged for cash.
            </li>
            <li>
              Partners, and cash rewards earned under the earlier rules, are
              paid by bank transfer after the waiting period (currently 14
              days, the refund window), usually once a month, to the payout
              account registered in the bot.
            </li>
            <li>
              If the referred license is refunded or revoked before a cash
              reward is paid, that reward is cancelled. Rewards earned before
              the programme ends are still given.
            </li>
            <li>
              Rewards obtained through fake accounts, self-referral or other
              abuse are cancelled, and the license may be revoked (EULA §5).
            </li>
            <li>
              Partner links (for groups, channels and creators) follow these
              same rules but may carry their own discount and reward, agreed
              with the partner and shown on the partner&rsquo;s page in the bot.
            </li>
          </ul>
        </div>
      </section>
    </>
  );
}