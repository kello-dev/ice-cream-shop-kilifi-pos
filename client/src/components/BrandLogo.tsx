export function BrandLogo({
  compact = false,
  showTagline = true,
}: {
  compact?: boolean;
  showTagline?: boolean;
}) {
  return (
    <div className="flex items-center gap-3">
      <img
        src="/logo.svg"
        alt="Ice Cream Shop Kilifi Logo"
        className={compact ? 'h-10 w-10 rounded-full shadow-sm' : 'h-14 w-14 rounded-full shadow-md'}
      />
      <div>
        <h1
          className={`font-display font-bold tracking-tight text-kilifi-chocolate ${
            compact ? 'text-base leading-tight' : 'text-xl leading-tight'
          }`}
        >
          Ice Cream Shop <span className="text-kilifi-pink">Kilifi</span>
        </h1>
        {showTagline && (
          <p className="text-xs font-medium italic text-kilifi-chocolate-soft">
            Scoops of Happiness, Sweet Memories.
          </p>
        )}
      </div>
    </div>
  );
}
