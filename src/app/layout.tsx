import type { Metadata, Viewport } from "next";
import { ImageLightboxProvider } from "@/components/ui/ImageLightbox";
import "@/styles/globals.css";

export const metadata: Metadata = {
  title: "Heimdall — Personal Wardrobe & Lookbook OS",
  description:
    "Graphic Realism Menswear Telemetry, Full-Body Lookbooks, Commute Weather & Laundry OS",
  manifest: "/manifest.json",
  icons: {
    icon: [
      { url: "/icon.svg", type: "image/svg+xml" },
      { url: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
      { url: "/favicon.ico", sizes: "any" },
    ],
    shortcut: "/favicon.ico",
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "Heimdall",
  },
};

export const viewport: Viewport = {
  themeColor: "#EAEBE6",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
};

const THEME_INIT_SCRIPT = `(() => {
  try {
    var t = localStorage.getItem('heimdall_theme') === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = t;
    document.documentElement.classList.toggle('dark', t === 'dark');
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute('content', t === 'dark' ? '#090A0D' : '#EAEBE6');
  } catch (e) {}
})();`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@600;700&family=IBM+Plex+Mono:ital,wght@0,400;0,500;0,600;1,400&family=Instrument+Serif:ital@0;1&family=Space+Grotesk:wght@600;700&display=swap"
          rel="stylesheet"
        />
      </head>
      <body className="min-h-[100dvh] bg-[var(--bg-canvas)] text-[var(--ink-primary)] antialiased">
        <ImageLightboxProvider>{children}</ImageLightboxProvider>
      </body>
    </html>
  );
}
