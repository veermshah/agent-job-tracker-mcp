import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";

// Required by Next.js. The only pages are the owner-only /board views; everything else is route handlers.
const themeBoot = `(function(){try{var t=localStorage.getItem("board-theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t;}catch(e){}})();`;

export const metadata = {
  title: "Job Tracker",
  manifest: "/manifest.webmanifest",
  appleWebApp: { capable: true, title: "Job Tracker", statusBarStyle: "black-translucent" as const },
};

export const viewport = { width: "device-width", initialScale: 1, viewportFit: "cover", themeColor: "#0f1218" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`} suppressHydrationWarning>
      <body style={{ margin: 0 }}>
        <script dangerouslySetInnerHTML={{ __html: themeBoot }} />
        {children}
      </body>
    </html>
  );
}
