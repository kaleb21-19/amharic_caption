"use client";

import { useEffect, useState } from "react";
import Tx from "@/components/Tx";
import {
  DL_WIN, DL_WIN_LITE, DL_MAC_ARM, DL_MAC_ARM_LITE, DL_MAC_X64, DL_MAC_X64_LITE, BOT_URL, SUPPORT_URL,
} from "@/lib/site";

// The install page, 2026-12-25 rebuild. It answers one question at a time:
// which file, what to press, where to open it, what if it fails. The visitor's
// computer is detected, so only one set of steps shows; the switch changes
// both the download and the steps. A phone cannot install the program, so it
// is sent to Telegram, where the file can be opened later on the computer.
//
// Keep the steps in line with what the installers print
// (tools/installers/Install.cmd / Install.command) and START HERE.html.

const TG_DL = BOT_URL + "?start=dl";

const makeCaptions = {
  t: { am: "የመጀመሪያ ካፕሽንዎን ይስሩ", en: "Make your first captions" },
  c: {
    am: "መጀመሪያ «የአማርኛ ሞዴሉን አውርድ» ይጫኑ። 610 MB ገደማ ነው፤ አንድ ጊዜ ብቻ ይወርዳል፣ ኢንተርኔት ቢቋረጥም ካቆመበት ይቀጥላል። ከዚያ ካፕሽን ይስሩ፤ የመጀመሪያዎቹ 7 ቀናት ነጻ ናቸው፣ ሁሉም ክፍት።",
    en: "First press “Download the Amharic model”. It is about 610 MB, downloads only once, and continues where it stopped if your internet drops. Then make captions: the first 7 days are free, everything open.",
  },
};

const openIt = (quit) => ({
  t: { am: "ይክፈቱት", en: "Open it" },
  ways: [
    { h: "Premiere Pro / After Effects",
      am: <>ፕሮግራሙን በ<kbd>{quit}</kbd> ሙሉ በሙሉ ዘግተው እንደገና ይክፈቱ። ፕሮጀክት ከከፈቱ በኋላ <kbd>Window → Extensions → Amharic Captions Pro</kbd> ይምረጡ።</>,
      en: <>Quit it fully with <kbd>{quit}</kbd> and open it again. Open a project, then choose <kbd>Window → Extensions → Amharic Captions Pro</kbd>.</> },
    { h: "CapCut / DaVinci Resolve",
      am: <>ዴስክቶፕ ላይ <kbd>Amharic Captions Studio</kbd> ን ይክፈቱና ቪዲዮዎን ወደ መስኮቱ ይጎትቱ። Adobe አያስፈልግም።</>,
      en: <>Open <kbd>Amharic Captions Studio</kbd> on your desktop and drag your video in. You don&apos;t need Adobe.</> },
  ],
});

const modelStopped = [
  { am: "የሞዴሉ ማውረድ ቆመ", en: "The model download stopped" },
  {
    am: "ኢንተርኔትዎ ተቋርጧል። «ማውረዱን ቀጥል» ይጫኑ፤ ካቆመበት ይቀጥላል። ደጋግሞ ካልተሳካ ከማውረጃው በታች ያለውን ሙሉ ፓኬጅ ይጠቀሙ።",
    en: "Your internet dropped. Press “Resume download” and it continues where it stopped. If it keeps failing, use the full package under the download button.",
  },
];
const notInMenu = (quit) => [
  { am: "ፓነሉ በExtensions ውስጥ አይታይም", en: "The panel is not in the Extensions menu" },
  {
    am: `Premiere ሙሉ በሙሉ አልተዘጋም ወይም ፕሮጀክት አልተከፈተም። በ${quit} ይዝጉት፣ እንደገና ይክፈቱት፣ ፕሮጀክት ይክፈቱ፣ ከዚያ ሜኑውን ይመልከቱ። Premiere ወይም After Effects 2022 ወይም ከዚያ በኋላ ያለ ስሪት ያስፈልጋል።`,
    en: `Premiere was not fully quit, or no project is open. Quit with ${quit}, open it again, open a project, then look in the menu. You need Premiere or After Effects 2022 or newer.`,
  },
];

const OS = {
  win: {
    label: "Windows",
    sub: "10 / 11",
    files: [{ name: "Windows", size: "133 MB", href: DL_WIN_LITE }],
    steps: [
      { t: { am: "ዚፑን ይክፈቱ", en: "Unzip the file" },
        c: {
          am: <>ባወረዱት ፋይል ላይ በቀኝ ጠቅ ያድርጉና <kbd>Extract All</kbd> ይምረጡ። ይህን ሳያደርጉ ጫኚው አይሰራም።</>,
          en: <>Right-click the file you downloaded and choose <kbd>Extract All</kbd>. The installer does not work without this.</> } },
      { t: { am: "ጫኚውን ይክፈቱ", en: "Run the installer" },
        c: {
          am: <>በወጣው ፎልደር ውስጥ <kbd>Install.cmd</kbd> ን ሁለቴ ይጫኑና የሚለውን ይከተሉ። <kbd>INSTALLATION SUCCESSFUL</kbd> እስኪል ይጠብቁ፤ አንድ ደቂቃ ገደማ ይወስዳል።</>,
          en: <>In the extracted folder, double-click <kbd>Install.cmd</kbd> and follow what it says. Wait for <kbd>INSTALLATION SUCCESSFUL</kbd>, about a minute.</> },
        warn: {
          am: <>«Windows protected your PC» ካለ <kbd>More info</kbd>፣ ከዚያ <kbd>Run anyway</kbd> ይጫኑ።</>,
          en: <>If you see “Windows protected your PC”, press <kbd>More info</kbd>, then <kbd>Run anyway</kbd>.</> } },
      openIt("File → Exit"),
      makeCaptions,
    ],
    trouble: [
      [
        { am: "Install.cmd አላገኘሁም", en: "I can't find Install.cmd" },
        { am: "ዚፑ አልተከፈተም። ፋይሉ ላይ በቀኝ ጠቅ አድርገው Extract All ይምረጡ፣ ከዚያ የወጣውን ፎልደር ይክፈቱ።",
          en: "The file is still zipped. Right-click it, choose Extract All, then open the extracted folder." },
      ],
      [
        { am: "ጫኚው «ALMOST THERE» ይላል", en: "The installer says “ALMOST THERE”" },
        { am: "ብዙውን ጊዜ አንቲቫይረሱ አንድ ፋይል አግዷል። በመስኮቱ ላይ የተጻፉትን ደረጃዎች ይከተሉ፤ ወይም Troubleshooting ፎልደር ውስጥ Repair.cmd ላይ በቀኝ ጠቅ አድርገው Run as administrator ይምረጡ፣ ከዚያ Install.cmd ን እንደገና ይክፈቱ።",
          en: "Usually your antivirus blocked a file. Follow the steps written in that window, or open the Troubleshooting folder, right-click Repair.cmd, choose Run as administrator, then run Install.cmd again." },
      ],
      notInMenu("File → Exit"),
      modelStopped,
      [
        { am: "የድሮው ስሪት መከፈቱን ቀጥሏል", en: "An old version keeps opening" },
        { am: "በProgram Files ውስጥ የቆየ ቅጂ ሊኖር ይችላል። ጫኚው ካገኘው ቦታውን ይነግርዎታል። ያንን ቅጂ ይሰርዙት፣ Premiere ን ሙሉ በሙሉ ዘግተው እንደገና ይክፈቱ።",
          en: "There may be an older copy in Program Files. The installer tells you where when it finds one. Delete that copy, quit Premiere fully and open it again." },
      ],
    ],
    log: "%TEMP%\\amharic-captions-install.log",
  },
  mac: {
    label: "Mac",
    sub: "",
    files: [
      { name: "Apple Silicon (M1+)", size: "179 MB", href: DL_MAC_ARM_LITE },
      { name: "Intel", size: "201 MB", href: DL_MAC_X64_LITE },
    ],
    steps: [
      { t: { am: "ዚፑን ይክፈቱ", en: "Unzip the file" },
        c: {
          am: "ያወረዱትን ፋይል ሁለቴ ይጫኑ። ፎልደር ይወጣል፤ ይክፈቱት።",
          en: "Double-click the file you downloaded. A folder appears; open it." } },
      { t: { am: "ጫኚውን ይክፈቱ", en: "Run the installer" },
        c: {
          am: <><kbd>Install.command</kbd> ን ሁለቴ ይጫኑ። Terminal ተከፍቶ ይሰራዋል። <kbd>INSTALLATION SUCCESSFUL</kbd> እስኪል ይጠብቁ።</>,
          en: <>Double-click <kbd>Install.command</kbd>. Terminal opens and does the work. Wait for <kbd>INSTALLATION SUCCESSFUL</kbd>.</> },
        warn: {
          am: <>macOS ካልፈቀደ <kbd>System Settings → Privacy &amp; Security</kbd> ውስጥ <kbd>Open Anyway</kbd> ይጫኑ። በቆየ macOS ላይ ፋይሉ ላይ በቀኝ ጠቅ አድርገው <kbd>Open</kbd> ይምረጡ።</>,
          en: <>If macOS blocks it, go to <kbd>System Settings → Privacy &amp; Security</kbd> and press <kbd>Open Anyway</kbd>. On an older macOS, right-click the file and choose <kbd>Open</kbd>.</> } },
      openIt("⌘Q"),
      makeCaptions,
    ],
    trouble: [
      [
        { am: "የእኔ Mac Apple Silicon ነው ወይስ Intel?", en: "Is my Mac Apple Silicon or Intel?" },
        { am: "የApple ሜኑ → About This Mac ይክፈቱ። «Apple M1»፣ M2 ወይም ከዚያ በላይ ካለ Apple Silicon ነው። Intel ካለ የIntel ፋይሉን ያውርዱ። የተሳሳተው ፋይል ቢጫንም አይሰራም።",
          en: "Open the Apple menu → About This Mac. If it says Apple M1, M2 or later, it is Apple Silicon. If it says Intel, download the Intel file. The wrong one installs but does not run." },
      ],
      [
        { am: "ሁለቴ ስጫን ምንም አይከሰትም", en: "Nothing happens when I double-click" },
        { am: "macOS በጽሑፍ ማረሚያ ከፍቶት ሊሆን ይችላል። ፋይሉ ላይ በቀኝ ጠቅ አድርገው Open With → Terminal ይምረጡ።",
          en: "macOS may have opened it in a text editor. Right-click the file and choose Open With → Terminal." },
      ],
      notInMenu("⌘Q"),
      modelStopped,
    ],
    log: "/tmp/amharic-captions-install.log",
  },
};

function detect() {
  const ua = navigator.userAgent || "";
  // an iPad says it is a Mac; only the touch points give it away
  if (/android|iphone|ipad|ipod/i.test(ua) || (/mac/i.test(navigator.platform || "") && navigator.maxTouchPoints > 1)) return "phone";
  if (/mac/i.test(ua)) return "mac";
  return "win";
}

export default function InstallGuide() {
  // Windows first for the server HTML (most customers), corrected on mount.
  const [os, setOs] = useState("win");
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    const d = detect();
    if (d === "phone") setPhone(true); else setOs(d);
  }, []);
  const a = OS[os];

  const osSwitch = (
    <div className="i-os" role="group" aria-label="Your computer">
      {Object.entries(OS).map(([id, o]) => (
        <button key={id} type="button" aria-pressed={os === id} className={os === id ? "on" : ""} onClick={() => setOs(id)}>
          {o.label} <span>{o.sub}</span>
        </button>
      ))}
    </div>
  );

  return (
    <>
      {/* ------------------------------------------------- title + download */}
      <section className="h-hero i-hero" id="download">
        <div className="h-wrap i-hero-in">
          <div>
            <h1 className="h-title i-title">
              <Tx am={<>ያውርዱ፣ ይጫኑ፣<br />ካፕሽን ይስሩ።</>} en="Download, install, make captions." />
            </h1>
            <p className="h-lead">
              <Tx am="መጫኑ ጥቂት ደቂቃ ብቻ ይወስዳል። የቴክኒክ እውቀት አያስፈልግም።" en="Installing takes only a few minutes. No technical skills needed." />
            </p>
            <p className="h-note">
              <Tx am="Windows 10/11 ወይም macOS፣ እና 2 GB ገደማ ነጻ ቦታ ያስፈልጋል።" en="You need Windows 10/11 or macOS, and about 2 GB of free space." />
            </p>
          </div>

          <div className="i-get">
            {phone ? (
              <>
                <h2><Tx am="ፕሮግራሙ የሚሰራው በኮምፒውተር ላይ ነው።" en="The program runs on a computer." /></h2>
                <p><Tx am="ፋይሉን በቴሌግራም ይቀበሉ፤ ከዚያ በኮምፒውተርዎ ላይ ቴሌግራምን ከፍተው ያውርዱት።" en="Get the file in Telegram, then open Telegram on your computer and download it there." /></p>
                <a className="h-btn h-btn-main" href={TG_DL} target="_blank" rel="noopener"><Tx am="በቴሌግራም ይቀበሉ" en="Get it in Telegram" /></a>
              </>
            ) : (
              <>
                <h2><Tx am="ኮምፒውተርዎ" en="Your computer" /></h2>
                {osSwitch}
                <div className="i-files">
                  {a.files.map((f, i) => (
                    <a key={f.name} className={i === 0 ? "h-btn h-btn-main" : "h-btn h-btn-quiet"} href={f.href}>
                      <Tx am={`ለ${f.name} ያውርዱ`} en={`Download for ${f.name}`} /> <span className="i-size">{f.size}</span>
                    </a>
                  ))}
                  {/* fast, often cheaper data in Ethiopia, and it resumes */}
                  <a className="h-btn h-btn-quiet" href={TG_DL} target="_blank" rel="noopener"><Tx am="በቴሌግራም ያውርዱ" en="Download in Telegram" /></a>
                </div>
              </>
            )}
            <p className="i-owner">
              <Tx am="አስቀድመው ጭነዋል? በላዩ ላይ ይጫኑት፤ ፈቃድዎ አይጠፋም።" en="Already have it? Install over it; you keep your license." />
            </p>
            <details className="i-full">
              <summary><Tx am="ኢንተርኔት በሌለው ኮምፒውተር ላይ ልጫን" en="Install on a computer with no internet" /></summary>
              <p>
                <Tx am="ሙሉው ፓኬጅ የአማርኛ ሞዴሉን ይዟል። አውርደው በፍላሽ ይውሰዱት፦" en="The full package has the Amharic model inside. Download it and carry it on a USB stick:" />
              </p>
              <ul>
                <li><a href={DL_WIN}>Windows</a> <span>678 MB</span></li>
                <li><a href={DL_MAC_ARM}>Mac, Apple Silicon</a> <span>723 MB</span></li>
                <li><a href={DL_MAC_X64}>Mac, Intel</a> <span>744 MB</span></li>
              </ul>
            </details>
          </div>
        </div>
      </section>

      {/* ----------------------------------------------------------- steps */}
      <section className="h-sec" id="steps" aria-labelledby="st-h">
        <div className="h-wrap h-split">
          <div className="h-split-head">
            <h2 id="st-h" className="h-h2"><Tx am="ካወረዱ በኋላ" en="After the download" /></h2>
            <p className="h-sub i-sub"><Tx am="ደረጃዎቹ ለዚህ ኮምፒውተር ናቸው፦" en="These steps are for:" /></p>
            {osSwitch}
          </div>
          <ol className="i-steps">
            {a.steps.map((s, i) => (
              <li key={s.t.en}>
                <span className="h-step-n" aria-hidden="true">{i + 1}</span>
                <div>
                  <h3><Tx am={s.t.am} en={s.t.en} /></h3>
                  {s.c && <p><Tx am={s.c.am} en={s.c.en} /></p>}
                  {s.warn && <p className="i-warn"><Tx am={s.warn.am} en={s.warn.en} /></p>}
                  {s.ways && (
                    <div className="i-ways">
                      {s.ways.map((w) => (
                        <div key={w.h}><h4>{w.h}</h4><p><Tx am={w.am} en={w.en} /></p></div>
                      ))}
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </div>
      </section>

      {/* ------------------------------------------------------------ help */}
      <section className="h-sec i-last" id="trouble" aria-labelledby="tr-h">
        <div className="h-wrap h-split">
          <div className="h-split-head">
            <h2 id="tr-h" className="h-h2"><Tx am="ችግር ካጋጠመዎት" en="If something goes wrong" /></h2>
            <p className="h-sub"><Tx am="መልሱን እዚህ ካላገኙ የሚያዩትን ስክሪንሾት ይላኩልን።" en="If the answer isn't here, send us a screenshot of what you see." /></p>
            <div className="h-ctas">
              <a className="h-btn h-btn-quiet" href={SUPPORT_URL} target="_blank" rel="noopener"><Tx am="ለድጋፍ ይጻፉ" en="Message support" /></a>
            </div>
          </div>
          <div className="h-faq">
            {a.trouble.map(([q, ans]) => (
              <details key={os + q.en}>
                <summary><Tx am={q.am} en={q.en} /></summary>
                <p><Tx am={ans.am} en={ans.en} /></p>
              </details>
            ))}
            {/* No registry / Terminal steps on purpose: support reads the log. */}
            <details key={os + "log"}>
              <summary><Tx am="ድጋፍ የመጫኛ መዝገቡን (log) ጠየቀኝ" en="Support asked me for the install log" /></summary>
              <p><Tx am={<>ፋይሉ እዚህ ነው፦ <kbd>{a.log}</kbd>። በቴሌግራም ይላኩልን።</>} en={<>The file is here: <kbd>{a.log}</kbd>. Send it to us on Telegram.</>} /></p>
            </details>
          </div>
        </div>
      </section>
    </>
  );
}
