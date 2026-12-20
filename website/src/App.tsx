import { useEffect } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { WebsiteLayout } from './components/WebsiteLayout';
import { HomePage } from './pages/HomePage';
import { MenuPage } from './pages/MenuPage';
import { GalleryPage } from './pages/GalleryPage';
import { VisitUsPage } from './pages/VisitUsPage';
import { ContactPage } from './pages/ContactPage';
import { SHOP_INFO } from './config/shopInfo';

function CanonicalSync() {
  const { pathname } = useLocation();

  useEffect(() => {
    const existing = document.querySelector('link[rel="canonical"]');
    if (!SHOP_INFO.canonicalBaseUrl) {
      existing?.remove();
      return;
    }
    const base = SHOP_INFO.canonicalBaseUrl.replace(/\/+$/, '');
    const href = `${base}${pathname === '/' ? '/' : pathname}`;
    if (existing) {
      existing.setAttribute('href', href);
    } else {
      const link = document.createElement('link');
      link.setAttribute('rel', 'canonical');
      link.setAttribute('href', href);
      document.head.appendChild(link);
    }

    const ogUrl = document.querySelector('meta[property="og:url"]');
    if (ogUrl) {
      ogUrl.setAttribute('content', href);
    } else {
      const meta = document.createElement('meta');
      meta.setAttribute('property', 'og:url');
      meta.setAttribute('content', href);
      document.head.appendChild(meta);
    }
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
          <Route path="/visit-us" element={<VisitUsPage />} />
          <Route path="/contact" element={<ContactPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </WebsiteLayout>
    </BrowserRouter>
  );
}
