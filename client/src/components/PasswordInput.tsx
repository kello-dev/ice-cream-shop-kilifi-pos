import React, { useState } from 'react';
import { Eye, EyeOff, Lock } from 'lucide-react';

interface PasswordInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> {
  showLockIcon?: boolean;
}

export function PasswordInput({
  showLockIcon = true,
  className = '',
  ...props
}: PasswordInputProps) {
  const [visible, setVisible] = useState(false);

  return (
    <div className="relative">
      {showLockIcon && (
        <Lock className="pointer-events-none absolute left-3.5 top-3 h-4 w-4 text-kilifi-chocolate-soft" />
      )}
      <input
        {...props}
        type={visible ? 'text' : 'password'}
        className={
          className ||
          `w-full rounded-xl border border-kilifi-cream-border bg-kilifi-cream ${
            showLockIcon ? 'pl-10' : 'pl-3.5'
          } pr-10 py-2.5 text-sm focus:border-kilifi-pink focus:outline-none focus:ring-2 focus:ring-kilifi-pink/20`
        }
      />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? 'Hide password' : 'Show password'}
        title={visible ? 'Hide password' : 'Show password'}
        className="absolute right-2.5 top-2 rounded-lg p-1 text-kilifi-chocolate-soft hover:bg-kilifi-cream-border/40 hover:text-kilifi-chocolate transition"
      >
        {visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
      </button>
    </div>
  );
}
