import React, { useState } from 'react';
import { NavLink } from 'react-router-dom';
import { Menu, X, MapPin, Clock, Phone, Lock } from 'lucide-react';
import { BrandMark } from './BrandMark';
import { SocialProfileButtons } from './SocialLinks';
import { SHOP_INFO } from '../config/shopInfo';

const NAV_ITEMS = [
  { to: '/', label: 'Home' },
  { to: '/menu', label: 'Menu' },
  { to: '/gallery', label: 'Gallery' },
  { to: '/team', label: 'Meet Our Team' },
  { to: '/visit-us', label: 'Visit Us' },
  { to: '/contact', label: 'Contact' },
];

export function WebsiteLayout({ children }: { children: React.ReactNode }) {
  const [mobileOpen, setMobileOpen] = useState(false);

  return (
    <div className="min-h-screen flex flex-col bg-kilifi-cream text-kilifi-chocolate">
      <header className="sticky top-0 z-40 bg-kilifi-cream/95 backdrop-blur border-b border-kilifi-cream-border">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-3 flex items-center justify-between gap-4">
          <NavLink to="/" onClick={() => setMobileOpen(false)} aria-label={SHOP_INFO.businessName} className="min-w-0">
            <BrandMark />
          </NavLink>

          <nav className="hidden md:flex items-center gap-0.5 lg:gap-1 shrink-0" aria-label="Main navigation">
            {NAV_ITEMS.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.to === '/'}
                className={({ isActive }) =>
                  `whitespace-nowrap px-2 lg:px-3.5 py-1.5 lg:py-2 rounded-full text-xs lg:text-sm font-semibold transition-colors ${
                    isActive
                      ? 'bg-kilifi-pink text-white'
                      : 'text-kilifi-chocolate hover:bg-kilifi-pink-light hover:text-kilifi-pink-dark'
                  }`
                }
              >
                {item.label}
              </NavLink>
            ))}
          </nav>

          <button
            type="button"
            className="md:hidden p-2 rounded-lg border border-kilifi-cream-border text-kilifi-chocolate hover:bg-kilifi-pink-light"
            onClick={() => setMobileOpen((prev) => !prev)}
            aria-expanded={mobileOpen}
            aria-label={mobileOpen ? 'Close navigation menu' : 'Open navigation menu'}
          >
            {mobileOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>

        {mobileOpen && (
          <nav
            className="md:hidden border-t border-kilifi-cream-border bg-kilifi-cream px-4 py-3 space-y-1"
            aria-label="Mobile navigation"
          >
            {NAV_ITEMS.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.to === '/'}
                onClick={() => setMobileOpen(false)}
                className={({ isActive }) =>
                  `block px-4 py-2.5 rounded-xl text-sm font-semibold transition-colors ${
                    isActive
                      ? 'bg-kilifi-pink text-white'
                      : 'text-kilifi-chocolate hover:bg-kilifi-pink-light'
                  }`
                }
              >
                {item.label}
              </NavLink>
            ))}
            <div className="pt-2 mt-2 border-t border-kilifi-cream-border">
              <a
                href={SHOP_INFO.staffLoginUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setMobileOpen(false)}
                className="flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-semibold text-kilifi-chocolate-soft hover:bg-kilifi-cream-warm"
              >
                <Lock className="h-3.5 w-3.5 text-kilifi-pink" />
                Staff Login
              </a>
            </div>
          </nav>
        )}
      </header>

      <main className="flex-1">{children}</main>

      <footer className="bg-kilifi-chocolate text-kilifi-cream border-t border-kilifi-cream-border mt-16">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-10 grid grid-cols-1 md:grid-cols-3 gap-8">
          <div>
            <NavLink to="/" className="inline-flex flex-col sm:flex-row sm:items-center gap-3 group">
              <img
                src="/images/client-logo.jpg"
                alt="ICE CREAM SHOP KILIFI logo"
                width={162}
                height={60}
                decoding="async"
                className="h-14 sm:h-16 w-auto max-w-[200px] rounded-xl object-contain bg-white p-1.5 border border-kilifi-cream-border shadow-sm shrink-0 group-hover:scale-[1.03] transition-transform"
              />
              <div>
                <p className="font-display text-lg font-bold text-white group-hover:text-kilifi-pink-light transition-colors">
                  {SHOP_INFO.businessName}
                </p>
                <p className="text-sm italic text-kilifi-pink-light mt-1">{SHOP_INFO.tagline}</p>
              </div>
            </NavLink>
          </div>
          <div className="space-y-2 text-sm text-kilifi-cream/90">
            <p className="flex items-start gap-2">
              <MapPin className="h-4 w-4 text-kilifi-pink-light shrink-0 mt-0.5" />
              <span>{SHOP_INFO.address}</span>
            </p>
            <p className="flex items-start gap-2">
              <Clock className="h-4 w-4 text-kilifi-pink-light shrink-0 mt-0.5" />
              <span>{SHOP_INFO.openingHours}</span>
            </p>
            <p className="flex items-start gap-2">
              <Phone className="h-4 w-4 text-kilifi-pink-light shrink-0 mt-0.5" />
              {SHOP_INFO.phoneHref ? (
                <a href={SHOP_INFO.phoneHref} className="hover:text-white underline-offset-4 hover:underline">
                  {SHOP_INFO.phoneDisplay}
                </a>
              ) : (
                <span>{SHOP_INFO.phoneDisplay}</span>
              )}
            </p>
          </div>
          <div className="space-y-4 md:text-right">
            <div className="flex flex-wrap gap-3 md:justify-end items-start text-sm">
              {NAV_ITEMS.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  className="text-kilifi-cream/90 hover:text-white underline-offset-4 hover:underline"
                >
                  {item.label}
                </NavLink>
              ))}
            </div>
            <div className="pt-3 border-t border-white/15 flex flex-col sm:flex-row sm:items-center md:flex-col md:items-end gap-3">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wider text-kilifi-pink-light mb-1.5">
                  Follow Us
                </p>
                <SocialProfileButtons compact />
              </div>
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wider text-kilifi-pink-light mb-1">
                  Staff Access
                </p>
                <a
                  href={SHOP_INFO.staffLoginUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-kilifi-cream/90 hover:text-white underline-offset-4 hover:underline"
                >
                  <Lock className="h-3.5 w-3.5 text-kilifi-pink-light" />
                  Staff Login
                </a>
              </div>
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}
