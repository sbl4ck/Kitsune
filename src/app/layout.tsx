import "./globals.css";
import type { Metadata } from "next";
import localFont from "next/font/local";

import NavBar from "@/components/navbar";
import Footer from "@/components/footer";
import Script from "next/script";
import QueryProvider from "@/providers/query-provider";
import TvMode from "@/components/tv/tv-mode";
import { Suspense } from "react";

import { ThemeProvider } from "@/components/theme-provider";

import { Toaster } from "@/components/ui/sonner";

const geistSans = localFont({
  src: "./fonts/GeistVF.woff",
  variable: "--font-geist-sans",
  weight: "100 900",
  display: "swap",
});
// const geistMono = localFont({
//   src: "./fonts/GeistMonoVF.woff",
//   variable: "--font-geist-mono",
//   weight: "100 900",
// });

/**
 * Runs before first paint. In the Kitsune TV app it switches the page to TV
 * mode right away and lays it out at 1280px wide: TV WebViews report a
 * 960px-wide screen, which would otherwise get the tablet layout (hamburger
 * menu, oversized cards). The WebView scales the 1280px page to fit the TV.
 */
const TV_BOOT_SCRIPT = `(function(){try{
var ua=navigator.userAgent||"";
var app=/KitsuneTV/i.test(ua);
var q=new URLSearchParams(location.search).get("tv");
var tv=app||q==="1"||(q!=="0"&&localStorage.getItem("kitsune_tv_mode")==="1");
if(!tv)return;
document.documentElement.classList.add("tv-mode");
if(!app)return;
var c="width=1280, user-scalable=no";
var apply=function(){var ms=document.querySelectorAll('meta[name="viewport"]');
if(!ms.length){var n=document.createElement("meta");n.name="viewport";n.content=c;document.head.appendChild(n);return;}
for(var i=0;i<ms.length;i++)if(ms[i].getAttribute("content")!==c)ms[i].setAttribute("content",c);};
apply();
new MutationObserver(apply).observe(document.head,{childList:true,subtree:true,attributes:true,attributeFilter:["content"]});
}catch(e){}})();`;

const APP_NAME = "Kitsune";
const APP_DEFAULT_TITLE = "Kitsune | Anime Streaming";
const APP_DESCRIPTION = "Stream your favourite anime with ease and no ads";

export const metadata: Metadata = {
  applicationName: APP_NAME,
  title: APP_DEFAULT_TITLE,
  description: APP_DESCRIPTION,
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: APP_DEFAULT_TITLE,
  },
  manifest: "/manifest.json",
  formatDetection: {
    telephone: false,
  },
  openGraph: {
    type: "website",
    siteName: APP_NAME,
    title: APP_DEFAULT_TITLE,
    description: APP_DESCRIPTION,
  },
  twitter: {
    card: "summary",
    title: APP_DEFAULT_TITLE,
    description: APP_DESCRIPTION,
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: TV_BOOT_SCRIPT }} />
        <Script
          src="https://www.googletagmanager.com/gtag/js?id=G-X9RZ58XPH1"
          strategy="lazyOnload"
        />
        <Script id="google-analytics" strategy="lazyOnload">
          {`
          window.dataLayer = window.dataLayer || [];
          function gtag(){dataLayer.push(arguments);}
          gtag('js', new Date());

          gtag('config', 'G-X9RZ58XPH1');`}
        </Script>
        <link rel="icon" href="/icon.png" type="image/png" sizes="192x192" />
        {/* Warm up connections to the image CDN and API used on almost every page. */}
        <link rel="preconnect" href="https://s4.anilist.co" />
        <link rel="dns-prefetch" href="https://s4.anilist.co" />
      </head>
      <body
        className={`${geistSans.className} antialiased max-w-[100vw] overflow-x-hidden`}
      >
        <ThemeProvider
          attribute="class"
          defaultTheme="dark"
          enableSystem
          disableTransitionOnChange
        >
          <QueryProvider>
            <Suspense fallback={null}>
              <TvMode />
            </Suspense>
            <NavBar />
            {children}
            <Footer />
          </QueryProvider>
        </ThemeProvider>
        <Toaster />
      </body>
    </html>
  );
}
