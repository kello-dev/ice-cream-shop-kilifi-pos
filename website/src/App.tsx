import { useEffect } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { WebsiteLayout } from './components/WebsiteLayout';
import { HomePage } from './pages/HomePage';
import { MenuPage } from './pages/MenuPage';
import { GalleryPage } from './pages/GalleryPage';
import { TeamPage } from './pages/TeamPage';
import { VisitUsPage } from './pages/VisitUsPage';
import { ContactPage } from './pages/ContactPage';
import { SHOP_INFO } from './config/shopInfo';

const ROUTE_META: Record<string, { title: string; description: string }> = {
  '/': {
    title: 'ICE CREAM SHOP KILIFI | Fresh Ice Cream, Sundaes & Milkshakes in Kilifi',
    description:
      'Visit ICE CREAM SHOP KILIFI on Naivas – Bofa Road, Kilifi, Kenya. Enjoy handcrafted scoops, sundaes, sorbets, and milkshakes daily from 10:45 AM to 10:00 PM.',
  },
  '/menu': {
    title: 'Menu | ICE CREAM SHOP KILIFI — Flavours, Sundaes, Sorbets & Milkshakes',
    description:
      'Browse our live Kilifi ice cream menu: 23 scoop flavours, sundaes, sorbets, exotics, milkshakes, and beverages. Order easily via WhatsApp.',
  },
  '/gallery': {
    title: 'Gallery | ICE CREAM SHOP KILIFI — Real Scoops & Sweet Moments',
    description:
      'Explore photos of handcrafted ice cream bowls, sundaes, milkshakes, and shop moments at ICE CREAM SHOP KILIFI in Kilifi, Kenya.',
  },
  '/team': {
    title: 'Meet Our Team | ICE CREAM SHOP KILIFI',
    description:
      'Meet the friendly team serving fresh scoops, sundaes, and milkshakes every day at ICE CREAM SHOP KILIFI.',
  },
  '/visit-us': {
    title: 'Visit Us | ICE CREAM SHOP KILIFI — Naivas – Bofa Road, Kilifi',
    description:
      'Find ICE CREAM SHOP KILIFI on Naivas – Bofa Road, opposite Kaloleni Probox Stage, blue building next to Alliance Tower, Kilifi. Open daily 10:45 AM–10:00 PM.',
  },
  '/contact': {
    title: 'Contact Us | ICE CREAM SHOP KILIFI — Phone, WhatsApp & Socials',
    description:
      'Call 0185400147, chat on WhatsApp, or follow @icecream_kilifi on Instagram and TikTok for ICE CREAM SHOP KILIFI in Kilifi, Kenya.',
  },
};

function setMetaTag(selector: string, attrName: 'name' | 'property', attrValue: string, content: string) {
  let el = document.querySelector(selector);
  if (!el) {
    el = document.createElement('meta');
    el.setAttribute(attrName, attrValue);
    document.head.appendChild(el);
  }
  el.setAttribute('content', content);
}

function CanonicalSync() {
  const { pathname } = useLocation();

  useEffect(() => {
    const normalizedPath = pathname === '/' ? '/' : pathname;
    const meta = ROUTE_META[normalizedPath] ?? ROUTE_META['/'];
    document.title = meta.title;
    setMetaTag('meta[name="description"]', 'name', 'description', meta.description);
    setMetaTag('meta[property="og:title"]', 'property', 'og:title', meta.title);
    setMetaTag('meta[property="og:description"]', 'property', 'og:description', meta.description);

    const existing = document.querySelector('link[rel="canonical"]');
    if (!SHOP_INFO.canonicalBaseUrl) {
      existing?.remove();
      return;
    }
    const base = SHOP_INFO.canonicalBaseUrl.replace(/\/+$/, '');
    const href = `${base}${normalizedPath}`;
    if (existing) {
      existing.setAttribute('href', href);
    } else {
      const link = document.createElement('link');
      link.setAttribute('rel', 'canonical');
      link.setAttribute('href', href);
      document.head.appendChild(link);
    }

    setMetaTag('meta[property="og:url"]', 'property', 'og:url', href);
  }, [pathname]);

  return null;
}

export function App() {
  return (
    <BrowserRouter>
      <CanonicalSync />
      <WebsiteLayout>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/menu" element={<MenuPage />} />
          <Route path="/gallery" element={<GalleryPage />} />
          <Route path="/team" element={<TeamPage />} />
          <Route path="/visit-us" element={<VisitUsPage />} />
          <Route path="/contact" element={<ContactPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </WebsiteLayout>
    </BrowserRouter>
  );
}
