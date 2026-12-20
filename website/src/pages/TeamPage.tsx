import { NavLink } from 'react-router-dom';
import { Heart, Sparkles, ArrowRight } from 'lucide-react';
import { SHOP_INFO } from '../config/shopInfo';

interface TeamMember {
  name: string;
  role: string;
  image: string;
  alt: string;
}

const TEAM_MEMBERS: TeamMember[] = [
  {
    name: 'Mariam Hussein',
    role: 'Team Player',
    image: '/images/team/mariam-hussein.jpg',
    alt: 'Mariam Hussein smiling in her ICE CREAM SHOP KILIFI uniform shirt',
  },
  {
    name: 'Abdullahi Daudi',
    role: 'Team Player',
    image: '/images/team/abdullahi-daudi.jpg',
    alt: 'Abdullahi Daudi smiling in his ICE CREAM SHOP KILIFI uniform shirt',
  },
];

export function TeamPage() {
  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-10 sm:py-14 space-y-12">
      <section className="text-center max-w-2xl mx-auto space-y-4">
        <span className="inline-flex items-center gap-1.5 px-3.5 py-1 rounded-full bg-kilifi-pink-light text-kilifi-pink-dark text-xs font-semibold uppercase tracking-wider">
          <Heart className="h-3.5 w-3.5 fill-current" />
          The Faces Behind Every Scoop
        </span>
        <h1 className="font-display text-3xl sm:text-4xl lg:text-5xl font-bold text-kilifi-chocolate tracking-tight">
          Meet Our Team
        </h1>
        <p className="text-base sm:text-lg text-kilifi-chocolate-soft leading-relaxed">
          Every cone, sundae, and milkshake at{' '}
          <span className="font-semibold text-kilifi-chocolate">{SHOP_INFO.businessName}</span> is served with
          warmth, care, and a welcoming Kilifi smile.
        </p>
      </section>

      <section aria-label="Team members" className="max-w-4xl mx-auto">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 sm:gap-8">
          {TEAM_MEMBERS.map((member) => (
            <article
              key={member.name}
              className="group bg-white rounded-3xl border border-kilifi-cream-border shadow-sm hover:shadow-md transition-all overflow-hidden flex flex-col"
            >
              <div className="relative aspect-[3/4] w-full overflow-hidden bg-kilifi-cream-warm">
                <img
                  src={member.image}
                  alt={member.alt}
                  width={768}
                  height={1024}
                  decoding="async"
                  className="h-full w-full object-cover object-top group-hover:scale-[1.02] transition-transform duration-500"
                />
              </div>
              <div className="p-6 text-center space-y-1.5 bg-kilifi-cream">
                <h2 className="font-display text-xl sm:text-2xl font-bold text-kilifi-chocolate">
                  {member.name}
                </h2>
                <p className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-kilifi-pink">
                  <Sparkles className="h-3.5 w-3.5" />
                  {member.role}
                </p>
              </div>
            </article>
          ))}
        </div>
      </section>

      <section className="max-w-4xl mx-auto rounded-3xl bg-gradient-to-br from-kilifi-pink to-kilifi-pink-dark text-white p-7 sm:p-10 text-center space-y-4 shadow-sm">
        <h2 className="font-display text-2xl sm:text-3xl font-bold">
          Come Say Hello in Kilifi
        </h2>
        <p className="text-sm sm:text-base text-white/90 max-w-xl mx-auto">
          Visit us {SHOP_INFO.openingHours.toLowerCase()} at {SHOP_INFO.address}, or browse our live flavours and
          treats online.
        </p>
        <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
          <NavLink
            to="/menu"
            className="inline-flex items-center gap-2 px-6 py-3 rounded-full bg-white text-kilifi-pink-dark font-semibold text-sm shadow-sm hover:bg-kilifi-cream transition-colors"
          >
            Explore Our Menu
            <ArrowRight className="h-4 w-4" />
          </NavLink>
          <NavLink
            to="/contact"
            className="inline-flex items-center gap-2 px-6 py-3 rounded-full bg-white/15 text-white border border-white/30 font-semibold text-sm hover:bg-white/25 transition-colors"
          >
            Contact Us
          </NavLink>
        </div>
      </section>
    </div>
  );
}
