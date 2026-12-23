import Link from "next/link";
import "./home.css";
import Reveal from "@/components/Reveal";
import LookPlayer from "@/components/LookPlayer";
import Tx from "@/components/Tx";
import { APP_URL, BOT_URL, BOT_USERNAME, ACCT_NAME, ACCOUNTS, SUPPORT_URL, PRICE_NUM, PRICE_M1_NUM, PRICE_M3_NUM } from "@/lib/site";

// 2026-12-24 rebuild. One bold thing: the hero is a caption playing in the
// program's own 8 Pro looks (tap to switch). Everything else is quiet:
// left-aligned text, few boxes, green only on the main action and the chosen
// item - the same rules as the panel's design (calm layout, brand green).

const editors = [
  { icon: "Pr", cls: "pr", name: "Premiere Pro",
    text: { am: "ካፕሽኖቹ በስታይሉ በታይምላይኑ ላይ ይገባሉ፤ እያንዳንዱ የሚታረም ክሊፕ ነው።", en: "Captions land on your timeline in your look, each an editable clip." } },
  { icon: "Ae", cls: "ae", name: "After Effects",
    text: { am: "በስታይሉ በኮምፖዚሽንዎ ውስጥ ይገባሉ፤ ለተጨማሪ አኒሜሽን ዝግጁ።", en: "Styled captions arrive in your composition, ready to animate further." } },
  { icon: "Cc", cls: "cc", name: "CapCut",
    text: { am: "በአንድ ጠቅታ አዲስ የCapCut ፕሮጀክት፤ ቪዲዮውና የሚታረሙ ካፕሽኖች።", en: "One click makes a CapCut project: the video plus editable captions." } },
  { icon: "Dv", cls: "dv", name: "DaVinci Resolve",
    text: { am: "እንደሚታረም Text+ በTimelineዎ ላይ። ነፃው DaVinciም ይሰራል።", en: "Editable Text+ on your timeline. The free DaVinci works too." } },
];

const features = [
  { t: { am: "ቃላትን አንድ በአንድ ያረጋግጡ", en: "Check words one by one" },
    c: { am: "አጠራጣሪ ቃላት ይደምቃሉ። Enter ትክክል ነው፤ ቢጽፉ ያርማሉ። 69,000 ቃላት ያሉት መዝገበ ቃላት ይጠቁማል።", en: "Doubtful words are marked. Enter keeps one, typing fixes it. A 69,000-word dictionary suggests." } },
  { t: { am: "በላቲን ፊደል ይጻፉ", en: "Type in Latin letters" },
    c: { am: "selam ብለው ሲጽፉ ሰላም ይሆናል። የአማርኛ ኪቦርድ አያስፈልግም።", en: "Type selam and get ሰላም. No Amharic keyboard needed." } },
  { t: { am: "ቃላትዎን ይማራል", en: "It learns your words" },
    c: { am: "አንድ ጊዜ ያረሙት ስም በሚቀጥለው ቪዲዮ በራሱ ትክክል ይሆናል።", en: "A name you fix once is right in the next video." } },
  { t: { am: "ቪዲዮውን በጽሑፍ ያርሙ", en: "Edit the video by its text" },
    c: { am: "ቃላትን መርጠው ✂ ሲጫኑ ያ ክፍል ይቆረጣል፤ ካፕሽኖቹም አብረው ይሄዳሉ።", en: "Select words and press ✂: that part is cut, and the captions follow." } },
  { t: { am: "ጸጥታን ያጽዱ", en: "Remove silences" },
    c: { am: "ረጅም ዝምታና «እ…» ድምፆች በአንድ ጠቅታ ይወጣሉ።", en: "Long pauses and “uh…” sounds go in one click." } },
  { t: { am: "ለTikTok ዝግጁ MP4", en: "A finished MP4" },
    c: { am: "ካፕሽኑ የተጻፈበት ቪዲዮ ለTikTok፣ Reels ወይም YouTube።", en: "The video with captions burned in, for TikTok, Reels or YouTube." } },
  { t: { am: "ሁሉም በኮምፒውተርዎ", en: "All on your computer" },
    c: { am: "ቪዲዮዎ ወደ የትም አይላክም። ያለ ኢንተርኔት ይሰራል።", en: "Your video is never uploaded. It works with no internet." } },
];

const steps = [
  { t: { am: "ይጫኑ፣ 30 ደቂቃ በነጻ ይሞክሩ", en: "Install, try 30 minutes free" },
    c: { am: "ጫኚውን ሁለቴ ይጫኑ፤ አንድ ደቂቃ ገደማ ይወስዳል። ከመክፈልዎ በፊት በራስዎ ቪዲዮ ይሞክሩ።", en: "Double-click the installer, about a minute. Try it on your own video before you pay." } },
  { t: { am: "ቪዲዮ ይምረጡ", en: "Pick your video" },
    c: { am: "ክሊፕ ይምረጡ ወይም ቪዲዮውን ወደ Studio ይጎትቱ። ካፕሽኖቹ በደቂቃዎች ይጻፋሉ።", en: "Select a clip or drag the video into the Studio. The captions are written in minutes." } },
  { t: { am: "ያርሙ፣ መልክ ይምረጡ፣ ይላኩ", en: "Fix, pick a look, send" },
    c: { am: "ከ8ቱ መልኮች አንዱን ይምረጡ፣ ወደ ኤዲተርዎ ይላኩ ወይም MP4 ያውጡ።", en: "Choose one of the 8 looks, send it to your editor, or export an MP4." } },
];

const faqs = [
  {
    q: { am: "ኢንተርኔት ያስፈልገኛል?", en: "Do I need internet to use it?" },
    a: {
      am: "አይ። ወደ ጽሑፍ መቀየሩ ሙሉ በሙሉ በኮምፒውተርዎ ላይ ይሰራል። ኢንተርኔት የሚያስፈልገው ለመጫን (የአማርኛ ሞዴሉ አንድ ጊዜ ይወርዳል፤ ቢቋረጥ ካቆመበት ይቀጥላል) እና የፈቃድ ቁልፍዎን ለመቀበል ብቻ ነው — ከዚያ በኋላ ያለ ኢንተርኔት መስራት ይችላሉ።",
      en: "No. Transcription runs entirely on your computer. You need internet once to install (the Amharic model downloads once, and continues if your connection drops) and once to receive your license key — after that you can work completely offline.",
    },
  },
  {
    q: { am: "ቪዲዮዬ የሆነ ቦታ ይላካል?", en: "Is my footage uploaded anywhere?" },
    a: {
      am: "በፍጹም። ቪዲዮዎና ድምፅዎ ከኮምፒውተርዎ አይወጡም። የሚላኩበት ሰርቨር የለም — ለዚህም ነው ያለ ኢንተርኔት የሚሰራው።",
      en: "Never. Your video and audio never leave your computer. There is no server to send it to, which is why it works with no connection at all.",
    },
  },
  {
    q: { am: "የትኞቹ የAdobe ስሪቶች ይሰራሉ?", en: "Which Adobe versions work?" },
    a: {
      am: "Premiere Pro 2022 (v22) እና ከዚያ በኋላ ያሉት፣ በWindows 10/11 እና macOS (Intel ወይም Apple Silicon)። After Effects 2022 እና ከዚያ በኋላ ያሉትም ይሰራሉ — ካፕሽኖቹ በኮምፖዚሽንዎ ውስጥ እንደ አንድ ቴክስት ሌየር ይገባሉ። ፓነሉ በ2021–2023 ስሪቶች ላይ አይከፈትም፤ እዚያ የ.srt መስሪያውን ይጠቀሙ።",
      en: "Premiere Pro 2022 (v22) and newer, on Windows 10/11 and macOS (Intel or Apple Silicon). After Effects 2022 and newer is supported too — captions arrive as one text layer in your composition. The panel does not load on 2021–2023 versions; use the drag-and-drop .srt tool there instead.",
    },
  },
  {
    q: { am: "በCapCut ወይም DaVinci Resolve ይሰራል?", en: "Does it work with CapCut or DaVinci Resolve?" },
    a: {
      am: "አዎ — በስታይሉ፣ እንደሚታረሙ ካፕሽኖች። ዴስክቶፕ ላይ «Make Amharic Captions» ይክፈቱ (Amharic Captions Studio)፣ ቪዲዮዎን ይጎትቱ። CapCut፦ «ወደ CapCut ላክ» — ቪዲዮውና ካፕሽኖቹ ከአኒሜሽናቸው ጋር በአዲስ የCapCut ፕሮጀክት ውስጥ ይገባሉ፤ እያንዳንዱ ካፕሽን የሚታረም ጽሑፍ ነው። DaVinci፦ «ወደ DaVinci ላክ»፣ ከዚያ በDaVinci Workspace → Scripts → Amharic Captions — ካፕሽኖቹ እንደ Text+ ይገባሉ፤ ነፃው DaVinciም ይሰራል። .srt ፋይልም ማስቀመጥ ይቻላል። የCapCut የስልክ መተግበሪያ አይደገፍም — CapCut ኮምፒውተር ላይ ይጠቀሙ።",
      en: "Yes — styled, as editable captions. Open “Make Amharic Captions” on your desktop (Amharic Captions Studio) and drag your video in. CapCut: “Send to CapCut” — the video and the captions, with their animation, arrive in a new CapCut project; every caption is an editable text. DaVinci: “Send to DaVinci”, then in DaVinci Workspace → Scripts → Amharic Captions — the captions arrive as Text+; the free DaVinci works too. You can still save an .srt as well. The CapCut phone app isn't supported — use CapCut on a computer.",
    },
  },
  {
    q: { am: "ምን ያህል ትክክል ነው?", en: "How accurate is it?" },
    a: {
      am: "ግልጽ ንግግርና ጥሩ ማይክራፎን ሲኖር አብዛኞቹ ቃላት በትክክል ይወጣሉ፤ የሚያስተካክሉት በአብዛኛው ስሞችንና ቁጥሮችን ነው። ውጤቱን እንደ ረቂቅ ይቁጠሩት፣ ከማተምዎ በፊት በፓነሉ ውስጥ ይገምግሙት።",
      en: "On clear speech with a good microphone most words come out right; you mainly fix names and numbers. Treat the result as a draft and review it in the panel before you publish.",
    },
  },
  {
    q: { am: "ፈቃዱ እንዴት ይሰራል?", en: "How does the license work?" },
    a: {
      am: "አንድ ቁልፍ ለአንድ ኮምፒውተር። ኮምፒውተር ከቀየሩ ወይም Windows እንደገና ከጫኑ ድጋፍን ያግኙ፤ ፈቃድዎን እናዛውርልዎታለን። ሁለተኛ አይግዙ። በስልክ ብቻ ከከፈሉ አጭር ኮድ ይደርስዎታል፤ «የፈቃድ ቁልፍ» ላይ ጽፈው «አግብር» ይጫኑ።",
      en: "One key per computer. Changed computer or reinstalled Windows? Message support and we'll move your license. Don't buy a second one. Paid from your phone only? You get a short code; type it into “License key” and press Activate.",
    },
  },
  {
    q: { am: "በኮምፒውተሬ ላይ ካልሰራስ?", en: "What if it doesn't work on my computer?" },
    a: {
      am: "በመጀመሪያ እናስተካክለዋለን። ፕሮግራሙ በኮምፒውተርዎ ላይ ካልሰራና በተገቢው ጊዜ ልናስተካክለው ካልቻልን፣ በገዙ በ14 ቀን ውስጥ ከጠየቁ ሙሉ ገንዘብዎ ይመለሳል። ዝርዝሩ በህጋዊ ውሎች ገጽ ላይ ነው።",
      en: "We fix it first. If the software does not work on your computer and we cannot resolve it within a reasonable time, you get a full refund when you ask within 14 days of purchase. Details are on the legal page.",
    },
  },
];

export const metadata = {
  alternates: { canonical: "/" },
};

export default function HomePage() {
  const num = (n) => Number(n).toLocaleString("en-US");
  const plans = [
    { n: num(PRICE_M1_NUM), am: "1 ወር", en: "1 month", subAm: "30 ቀን", subEn: "30 days" },
    { n: num(PRICE_M3_NUM), am: "3 ወር", en: "3 months", subAm: "90 ቀን", subEn: "90 days" },
    { n: num(PRICE_NUM), am: "1 ዓመት", en: "1 year", subAm: "365 ቀን፤ በወር ዝቅተኛው ዋጋ", subEn: "365 days, the lowest price per month", best: true },
  ];
  const faqLd = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqs.map((f) => ({
      "@type": "Question",
      name: f.q.en,
      acceptedAnswer: { "@type": "Answer", text: f.a.en },
    })),
  };

  return (
    <div className="home">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(faqLd) }} />

      {/* ------------------------------------------------------------ hero */}
      <section className="h-hero" id="top">
        <div className="h-wrap h-hero-in">
          <div className="h-hero-text">
            <h1 className="h-title">
              <Tx am={<>የአማርኛ ካፕሽን<br />በደቂቃዎች፣<br />በሰዓታት አይደለም።</>} en="Amharic captions in minutes, not hours." />
            </h1>
            <p className="h-lead">
              <Tx
                am="ቪዲዮዎን ያስገቡ፤ የአማርኛ ካፕሽኑ በራሱ ይጻፋል። ያርሙት፣ መልክ ይምረጡ፣ ወደ Premiere፣ After Effects፣ CapCut ወይም DaVinci ይላኩ።"
                en="Bring your video and the Amharic captions write themselves. Fix them, pick a look, and send them to Premiere, After Effects, CapCut or DaVinci."
              />
            </p>
            <div className="h-ctas">
              <Link className="h-btn h-btn-main" href="/install/">
                <Tx am="በነጻ ይሞክሩ" en="Try it free" />
              </Link>
              <a className="h-btn h-btn-quiet" href={APP_URL} target="_blank" rel="noopener">
                <Tx am="ይግዙ፤ ከ500 ብር" en="Buy, from ETB 500" />
              </a>
            </div>
            <p className="h-note">
              <Tx am="30 ደቂቃ በነጻ። Windows እና macOS። ቪዲዮዎ ከኮምፒውተርዎ አይወጣም።" en="30 minutes free. Windows and macOS. Your video never leaves your computer." />
            </p>
          </div>
          <div className="h-hero-play">
            <LookPlayer />
            <p className="h-play-note"><Tx am="አንዱን መልክ ይንኩ፤ በፕሮግራሙ ውስጥ እንደሚታየው።" en="Tap a look. This is how it shows in the program." /></p>
          </div>
        </div>
      </section>

      {/* --------------------------------------------------------- editors */}
      <section className="h-sec h-editors" id="editors" aria-labelledby="ed-h">
        <div className="h-wrap">
          <h2 id="ed-h" className="h-h2"><Tx am="አንድ ፈቃድ፣ አራት ኤዲተሮች።" en="One license, four editors." /></h2>
          <ul className="h-ed-list">
            {editors.map((e) => (
              <li key={e.name}>
                <span className={"h-ed-ico " + e.cls} aria-hidden="true">{e.icon}</span>
                <h3>{e.name}</h3>
                <p><Tx am={e.text.am} en={e.text.en} /></p>
              </li>
            ))}
          </ul>
        </div>
      </section>

      {/* -------------------------------------------------------- features */}
      <section className="h-sec" id="features" aria-labelledby="ft-h">
        <div className="h-wrap h-split">
          <div className="h-split-head">
            <h2 id="ft-h" className="h-h2"><Tx am="ካፕሽን ብቻ አይደለም።" en="More than captions." /></h2>
            <p className="h-sub"><Tx am="በፓነሉም በStudioም፣ በአንድ ፈቃድ ሁሉም አለ።" en="In the panel and the Studio, all in one license." /></p>
          </div>
          <dl className="h-feats">
            {features.map((f) => (
              <div key={f.t.en} className="h-feat">
                <dt><Tx am={f.t.am} en={f.t.en} /></dt>
                <dd><Tx am={f.c.am} en={f.c.en} /></dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      {/* ------------------------------------------------------------ steps */}
      <section className="h-sec" id="how" aria-labelledby="how-h">
        <div className="h-wrap">
          <h2 id="how-h" className="h-h2"><Tx am="በሶስት ደረጃ።" en="Three steps." /></h2>
          <ol className="h-steps">
            {steps.map((s, i) => (
              <li key={s.t.en}>
                <span className="h-step-n" aria-hidden="true">{i + 1}</span>
                <h3><Tx am={s.t.am} en={s.t.en} /></h3>
                <p><Tx am={s.c.am} en={s.c.en} /></p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      {/* ---------------------------------------------------- audio quality */}
      <section className="h-sec" id="quality" aria-labelledby="q-h">
        <div className="h-wrap h-split">
          <div className="h-split-head">
            <h2 id="q-h" className="h-h2"><Tx am="የትኛው ድምፅ በደንብ ይሰራል።" en="Which audio works best." /></h2>
            <p className="h-sub"><Tx am="ከመግዛትዎ በፊት ቢያውቁ እንመርጣለን።" en="We'd rather you know before you buy." /></p>
          </div>
          <div className="h-q">
            {[
              { cls: "good", h: { am: "በጣም ጥሩ", en: "Works great" },
                items: [{ am: "ግልጽ ንግግር", en: "Clear speech" }, { am: "ቅርብ ማይክራፎን", en: "A close microphone" }, { am: "ጸጥ ያለ ክፍል", en: "A quiet room" }] },
              { cls: "warn", h: { am: "ማረም ይጠይቃል", en: "Needs more fixing" },
                items: [{ am: "የስልክ ቀረጻ", en: "Phone recordings" }, { am: "የውጪ ቀረጻ፣ ንፋስ፣ መኪና", en: "Outdoors, wind, traffic" }, { am: "የሚደራረቡ ተናጋሪዎች", en: "Overlapping speakers" }] },
              { cls: "bad", h: { am: "ይቸገራል", en: "Struggles" },
                items: [{ am: "ማሚቶ ያለባቸው አዳራሾች", en: "Halls with echo" }, { am: "ከንግግሩ በላይ የሚጮህ ሙዚቃ", en: "Music louder than the speech" }, { am: "በጣም ደካማ ማይክራፎን", en: "A very poor microphone" }] },
            ].map((q) => (
              <div key={q.cls} className={"h-q-col " + q.cls}>
                <h3><Tx am={q.h.am} en={q.h.en} /></h3>
                <ul>{q.items.map((it) => <li key={it.en}><Tx am={it.am} en={it.en} /></li>)}</ul>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ---------------------------------------------------------- pricing */}
      <section className="h-sec" id="pricing" aria-labelledby="p-h">
        <div className="h-wrap">
          <h2 id="p-h" className="h-h2"><Tx am="ዋጋ" en="Price" /></h2>
          <p className="h-sub">
            <Tx am="ሶስቱም ሁሉንም ባህሪያት ይዘዋል። በራሳቸው አይታደሱም። በወር ጀምረው በ14 ቀን ውስጥ ዓመቱን ቢገዙ የከፈሉት ይቀነሳል።"
              en="All three have every feature, and none renews by itself. Start with a month, take the year within 14 days, and what you paid is taken off." />
          </p>
          <div className="h-plans">
            {plans.map((pl) => (
              <div key={pl.en} className={pl.best ? "h-plan best" : "h-plan"}>
                <h3 className="h-plan-term"><Tx am={pl.am} en={pl.en} /></h3>
                <p className="h-plan-price"><strong>{pl.n}</strong> <span><Tx am="ብር" en="ETB" /></span></p>
                <p className="h-plan-sub"><Tx am={pl.subAm} en={pl.subEn} /></p>
                <a className={pl.best ? "h-btn h-btn-main" : "h-btn h-btn-quiet"} href={APP_URL} target="_blank" rel="noopener">
                  <Tx am="ይግዙ" en="Buy" />
                </a>
              </div>
            ))}
          </div>
          <p className="h-buy-how">
            <Tx
              am="«ይግዙ» የኛን የቴሌግራም መተግበሪያ ይከፍታል። በባንክ ይክፈሉ፣ የደረሰኙን ስክሪንሾት ይላኩ፤ ሲረጋገጥ ፕሮግራሙ በራሱ ይነቃል።"
              en="“Buy” opens our Telegram app. Pay by bank and send the receipt screenshot; once it is confirmed, the program turns itself on."
            />
          </p>
        </div>
      </section>

      {/* ------------------------------------------------------- buy safely */}
      <section className="h-sec" id="safety" aria-labelledby="s-h">
        <div className="h-wrap h-split">
          <div className="h-split-head">
            <h2 id="s-h" className="h-h2"><Tx am="ከእኛ ብቻ ይግዙ።" en="Buy only from us." /></h2>
            <p className="h-sub"><Tx am="በቴሌግራም ሀሰተኛ ሻጮች አሉ። እያንዳንዱን ክፍያ ከዚህ ዝርዝር ጋር ያመሳክሩ።" en="Telegram has fake sellers. Check every payment against this list." /></p>
          </div>
          <dl className="h-safe">
            <div>
              <dt><Tx am="ሻጩ" en="The seller" /></dt>
              <dd>
                <a href={BOT_URL} target="_blank" rel="noopener">@{BOT_USERNAME}</a>
                <p><Tx am="የምንሸጠው በዚህ ቦትና በመተግበሪያው ብቻ ነው። ከቡድናችን ማንም በቀጥታ እንዲከፍሉት አይጠይቅዎትም።" en="We sell only through this bot and its app. Nobody from our team will ask you to pay them directly." /></p>
              </dd>
            </div>
            <div>
              <dt><Tx am="አካውንቶቹ" en="The accounts" /></dt>
              <dd>
                <p><Tx am={<>ስም፦ <strong>{ACCT_NAME}</strong>። ሌላ አካውንት የለንም።</>} en={<>Name: <strong>{ACCT_NAME}</strong>. We have no other accounts.</>} /></p>
                <ul className="h-accts">
                  {ACCOUNTS.map((a) => (
                    <li key={a.bank}><span>{a.bank}</span><span className="h-acct-n">{a.number}</span></li>
                  ))}
                </ul>
              </dd>
            </div>
            <div>
              <dt><Tx am="ቁልፉ" en="Your key" /></dt>
              <dd>
                <p><Tx am="የሚደርስዎ በቦቱ ውስጥ ብቻ ነው። በኢሜይል፣ ከማያውቁት ሰው ወይም በተጨማሪ ክፍያ በፍጹም አይመጣም።" en="It arrives only inside the bot. Never by email, never from a stranger, never for an extra fee." /></p>
                <a className="h-link" href={SUPPORT_URL} target="_blank" rel="noopener"><Tx am="አጠራጣሪ መልዕክት ሪፖርት ያድርጉ" en="Report a suspicious message" /></a>
              </dd>
            </div>
          </dl>
        </div>
      </section>

      {/* -------------------------------------------------------------- faq */}
      <section className="h-sec" id="faq" aria-labelledby="faq-h">
        <div className="h-wrap h-split">
          <div className="h-split-head">
            <h2 id="faq-h" className="h-h2"><Tx am="ጥያቄዎች" en="Questions" /></h2>
            <p className="h-sub"><Tx am="ሌላ ጥያቄ ካለዎት በመተግበሪያው ውስጥ ይጻፉልን።" en="Anything else? Write to us in the app." /></p>
          </div>
          <div className="h-faq">
            {faqs.map((f) => (
              <details key={f.q.en}>
                <summary><Tx am={f.q.am} en={f.q.en} /></summary>
                <p><Tx am={f.a.am} en={f.a.en} /></p>
              </details>
            ))}
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------ final */}
      <section className="h-sec h-final">
        <Reveal className="h-wrap">
          <h2 className="h-final-title"><Tx am="የአማርኛ ካፕሽንን በእጅ መጻፍ ይብቃ።" en="Stop typing Amharic captions by hand." /></h2>
          <div className="h-ctas">
            <Link className="h-btn h-btn-main" href="/install/"><Tx am="በነጻ ይሞክሩ" en="Try it free" /></Link>
            <a className="h-btn h-btn-quiet" href={APP_URL} target="_blank" rel="noopener"><Tx am="ይግዙ" en="Buy" /></a>
          </div>
        </Reveal>
      </section>
    </div>
  );
}
