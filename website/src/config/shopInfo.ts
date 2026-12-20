/**
 * Centralized business & contact configuration for ICE CREAM SHOP KILIFI.
 */
export interface ShopInfoConfig {
  businessName: string;
  tagline: string;
  address: string;
  addressConfirmed: boolean;
  openingHours: string;
  hoursConfirmed: boolean;
  phoneDisplay: string;
  phoneHref: string | null;
  whatsappDigits: string | null;
  googleMapsUrl: string;
  mapsConfirmed: boolean;
  instagramUrl: string | null;
  tiktokUrl: string | null;
  facebookUrl: string | null;
  socialHandle: string;
  staffLoginUrl: string;
  canonicalBaseUrl: string | null;
}

export const SHOP_INFO: ShopInfoConfig = {
  businessName: 'ICE CREAM SHOP KILIFI',
  tagline: 'Scoops of Happiness, Sweet Memories',
  address:
    'Naivas – Bofa Road, opposite Kaloleni Probox Stage, in the blue building next to Alliance Tower, Kilifi, Kenya',
  addressConfirmed: true,
  openingHours: 'Daily, 10:45 AM – 10:00 PM',
  hoursConfirmed: true,
  phoneDisplay: '0185400147',
  phoneHref: 'tel:+254185400147',
  whatsappDigits: '254185400147',
  googleMapsUrl:
    'https://www.google.com/maps/search/?api=1&query=Naivas%20Bofa%20Road%20Kaloleni%20Probox%20Stage%20Alliance%20Tower%20Kilifi%20Kenya',
  mapsConfirmed: false,
  instagramUrl: 'https://www.instagram.com/icecream_kilifi/',
  tiktokUrl: 'https://www.tiktok.com/@icecream_kilifi',
  facebookUrl: null,
  socialHandle: '@icecream_kilifi',
  staffLoginUrl: 'https://ice-cream-shop-kilifi-pos.onrender.com/login',
  canonicalBaseUrl: 'https://kilifiicecream.com',
};
