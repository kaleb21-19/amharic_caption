import "../home.css";
import "./install.css";
import InstallGuide from "@/components/InstallGuide";

export const metadata = {
  title: "መጫኛ · Install — Amharic Captions Pro",
  description:
    "አማርኛ ካፕሽን ፕሮን በWindows ወይም Mac ላይ ይጫኑ። Install Amharic Captions Pro on Windows 10/11 or macOS (Apple Silicon and Intel), for Premiere Pro, After Effects, CapCut and DaVinci Resolve.",
  alternates: { canonical: "/install/" },
};

const howToLd = {
  "@context": "https://schema.org",
  "@type": "HowTo",
  name: "Install Amharic Captions Pro",
  totalTime: "PT5M",
  step: [
    { "@type": "HowToStep", name: "Download and unzip", text: "Download the file for your computer and extract the zip." },
    { "@type": "HowToStep", name: "Run the installer", text: "Double-click Install.cmd on Windows or Install.command on macOS and wait for INSTALLATION SUCCESSFUL." },
    { "@type": "HowToStep", name: "Open it", text: "In Premiere Pro or After Effects: quit fully, reopen, open a project, then Window → Extensions → Amharic Captions Pro. For CapCut or DaVinci Resolve: open Amharic Captions Studio on the desktop." },
    { "@type": "HowToStep", name: "Make captions", text: "Download the Amharic model once, then make your first captions. The first 7 days are free, everything open." },
  ],
};

export default function InstallPage() {
  return (
    <div className="home">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(howToLd) }} />
      <InstallGuide />
    </div>
  );
}
