import { useEffect, useState } from 'react';
import { Edit2, KeyRound, Trash2, UserPlus } from 'lucide-react';
import { apiRequest } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { PasswordInput } from '../components/PasswordInput';
import { User, UserRole } from '../types';

export function UsersPage() {
  const { user: currentUser } = useAuth();
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [editing, setEditing] = useState<User | null>(null);

  const [username, setUsername] = useState('');
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<UserRole>('CASHIER');
  const [isActive, setIsActive] = useState(true);
  const [canProducts, setCanProducts] = useState(false);
  const [canInventory, setCanInventory] = useState(false);
  const [canDiscounts, setCanDiscounts] = useState(false);
  const [canRecipes, setCanRecipes] = useState(false);
  const [canPurchases, setCanPurchases] = useState(false);
  const [canShifts, setCanShifts] = useState(false);
  const [error, setError] = useState('');
  const [pwTarget, setPwTarget] = useState<User | null>(null);
  const [pwValue, setPwValue] = useState('');
  const [pwConfirm, setPwConfirm] = useState(false);
  const [pwError, setPwError] = useState('');
  const [pwSuccess, setPwSuccess] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<User | null>(null);
  const [deleteReason, setDeleteReason] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  const isAdmin = currentUser?.role === 'ADMIN';

  const handleDeleteUser = async () => {
    if (!deleteTarget || deleting) return;
    setDeleteError('');
    setDeleting(true);
    try {
      const res = await apiRequest<{ message: string }>(`/users/${deleteTarget.id}`, {
        method: 'DELETE',
        body: JSON.stringify({ reason: deleteReason.trim() }),
      });
      setPwSuccess(res.message);
      setDeleteTarget(null);
      setDeleteReason('');
      await loadUsers();
    } catch (err: any) {
      setDeleteError(err?.message || 'Failed to delete user');
    } finally {
      setDeleting(false);
    }
  };

  const loadUsers = async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ users: User[] }>('/users');
      setUsers(res.users);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadUsers();
  }, []);

  const openCreate = () => {
    setError('');
    setEditing(null);
    setUsername('');
    setFullName('');
    setEmail('');
    setPassword('');
    setRole('CASHIER');
    setIsActive(true);
    setCanProducts(false);
    setCanInventory(false);
    setCanDiscounts(false);
    setCanRecipes(false);
    setCanPurchases(false);
    setCanShifts(false);
    setShowModal(true);
  };

  const openEdit = (u: User) => {
    setError('');
    setEditing(u);
    setUsername(u.username);
    setFullName(u.full_name);
    setEmail(u.email || '');
    setPassword('');
    setRole(u.role);
    setIsActive(u.is_active);
    setCanProducts(u.can_manage_products);
    setCanInventory(u.can_manage_inventory);
    setCanDiscounts(u.can_authorize_discounts);
    setCanRecipes(u.can_manage_recipes);
    setCanPurchases(u.can_manage_suppliers_purchases);
    setCanShifts(u.can_manage_shifts);
    setShowModal(true);
  };

  const handleSave = async () => {
    setError('');
    if (role !== 'ADMIN' && !email.trim()) {
      setError('Non-administrator accounts require a unique email address.');
      return;
    }
    try {
      if (editing) {
        const body: Record<string, unknown> = {
          full_name: fullName,
          email,
          role,
          is_active: isActive,
          can_manage_products: canProducts,
          can_manage_inventory: canInventory,
          can_authorize_discounts: canDiscounts,
          can_manage_recipes: canRecipes,
          can_manage_suppliers_purchases: canPurchases,
          can_manage_shifts: canShifts,
        };
        if (password) body.password = password;
        await apiRequest(`/users/${editing.id}`, {
          method: 'PATCH',
          body: JSON.stringify(body),
        });
      } else {
        await apiRequest('/users', {
          method: 'POST',
          body: JSON.stringify({
            username,
            full_name: fullName,
            email,
            password,
            role,
            can_manage_products: canProducts,
            can_manage_inventory: canInventory,
            can_authorize_discounts: canDiscounts,
            can_manage_recipes: canRecipes,
            can_manage_suppliers_purchases: canPurchases,
            can_manage_shifts: canShifts,
          }),
        });
      }
      setShowModal(false);
      await loadUsers();
    } catch (err: any) {
      setError(err?.message || 'Failed to save user');
    }
  };

  const openPasswordModal = (u: User) => {
    setPwTarget(u);
    setPwValue('');
    setPwConfirm(false);
    setPwError('');
    setPwSuccess('');
  };

  const handleChangePassword = async () => {
    if (!pwTarget) return;
    setPwError('');
    setPwSuccess('');
    if (pwValue.length < 8) {
      setPwError('New password must be at least 8 characters.');
      return;
    }
    if (!pwConfirm) {
      setPwError('Please confirm that active sessions will be signed out.');
      return;
    }
    try {
      const res = await apiRequest<{ message: string; notified: boolean }>(
        `/users/${pwTarget.id}/change-password`,
        {
          method: 'POST',
          body: JSON.stringify({ newPassword: pwValue, confirm: true }),
        }
      );
      setPwSuccess(
        res.notified
          ? `${res.message} Notification email sent.`
          : res.message
      );
      setPwValue('');
      setPwConfirm(false);
    } catch (err: any) {
      setPwError(err?.message || 'Failed to change password');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="font-display text-2xl font-bold text-kilifi-chocolate">
            User & Role Management
          </h2>
          <p className="text-xs text-kilifi-chocolate-soft">
            {isAdmin
              ? 'Create, edit, activate/deactivate Admins, Managers, and Cashiers'
              : 'Staff directory (only Administrators can create or modify accounts)'}
          </p>
        </div>

        {isAdmin && (
          <button
            onClick={openCreate}
            className="inline-flex items-center gap-1.5 rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark"
          >
            <UserPlus className="h-4 w-4" /> Create User
          </button>
        )}
      </div>

      <div className="rounded-2xl border border-kilifi-cream-border bg-white shadow-sm overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-kilifi-cream-border bg-kilifi-cream-warm text-xs uppercase text-kilifi-chocolate-soft">
            <tr>
              <th className="px-4 py-3">Full Name</th>
              <th className="px-4 py-3">Username</th>
              <th className="px-4 py-3">Role</th>
              <th className="px-4 py-3">Permissions</th>
              <th className="px-4 py-3">Status</th>
              {isAdmin && <th className="px-4 py-3 text-right">Actions</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-kilifi-cream-border">
            {loading ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-kilifi-chocolate-soft">
                  Loading users...
                </td>
              </tr>
            ) : (
              users.map((u) => (
                <tr key={u.id} className="hover:bg-kilifi-cream-warm/40">
                  <td className="px-4 py-3 font-medium">
                    <div>{u.full_name}</div>
                    {u.email && <div className="text-xs text-kilifi-chocolate-soft">{u.email}</div>}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs">{u.username}</td>
                  <td className="px-4 py-3">
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                        u.role === 'ADMIN'
                          ? 'bg-kilifi-pink-light text-kilifi-pink'
                          : u.role === 'MANAGER'
                          ? 'bg-amber-50 text-amber-800'
                          : 'bg-slate-100 text-slate-700'
                      }`}
                    >
                      {u.role}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-xs text-kilifi-chocolate-soft">
                    {u.role === 'ADMIN'
                      ? 'Full System Access'
                      : u.role === 'CASHIER'
                      ? 'POS Terminal & Own History'
                      : [
                          u.can_manage_products && 'Products',
                          u.can_manage_inventory && 'Inventory',
                          u.can_manage_recipes && 'Recipes',
                          u.can_manage_suppliers_purchases && 'Purchases',
                          u.can_manage_shifts && 'Shifts',
                          u.can_authorize_discounts && 'Discounts',
                        ]
                          .filter(Boolean)
                          .join(', ') || 'Reports & Operations'}
                  </td>
                  <td className="px-4 py-3 text-xs">
                    <span
                      className={`rounded-full px-2.5 py-0.5 font-semibold ${
                        u.is_active ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'
                      }`}
                    >
                      {u.is_active ? 'Active' : 'Deactivated'}
                    </span>
                  </td>
                  {isAdmin && (
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          onClick={() => openEdit(u)}
                          className="inline-flex items-center gap-1 rounded-lg border border-kilifi-cream-border px-2.5 py-1 text-xs font-medium hover:bg-kilifi-cream-warm"
                        >
                          <Edit2 className="h-3.5 w-3.5" /> Edit
                        </button>
                        <button
                          onClick={() => openPasswordModal(u)}
                          className="inline-flex items-center gap-1 rounded-lg border border-kilifi-cream-border px-2.5 py-1 text-xs font-medium text-kilifi-chocolate hover:bg-kilifi-cream-warm"
                        >
                          <KeyRound className="h-3.5 w-3.5" /> Password
                        </button>
                        {u.id !== currentUser?.id && (
                          <button
                            onClick={() => {
                              setDeleteError('');
                              setDeleteReason('');
                              setDeleteTarget(u);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-100"
                          >
                            <Trash2 className="h-3.5 w-3.5" /> Delete
                          </button>
                        )}
                      </div>
                    </td>
                  )}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg">
              {editing ? `Edit ${editing.username}` : 'Create Staff Account'}
            </h3>
            {error && <div className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>}
            <div className="space-y-3 text-sm">
              {!editing && (
                <div>
                  <label className="block text-xs font-semibold mb-1">Username</label>
                  <input
                    type="text"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                  />
                </div>
              )}
              <div>
                <label className="block text-xs font-semibold mb-1">Full Name</label>
                <input
                  type="text"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Email (Optional)</label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">
                  {editing ? 'New Password (leave blank to keep)' : 'Password (min 6 chars)'}
                </label>
                <PasswordInput
                  showLockIcon={false}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 pr-10 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Role</label>
                <select
                  value={role}
                  onChange={(e) => setRole(e.target.value as UserRole)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                >
                  <option value="CASHIER">CASHIER</option>
                  <option value="MANAGER">MANAGER</option>
                  <option value="ADMIN">ADMIN</option>
                </select>
              </div>

              {role === 'MANAGER' && (
                <div className="rounded-xl bg-kilifi-cream-warm p-3 space-y-2 text-xs">
                  <div className="font-semibold text-kilifi-chocolate">Manager Permissions</div>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={canProducts}
                      onChange={(e) => setCanProducts(e.target.checked)}
                    />
                    Manage Products & Prices
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={canInventory}
                      onChange={(e) => setCanInventory(e.target.checked)}
                    />
                    Manage Inventory
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={canDiscounts}
                      onChange={(e) => setCanDiscounts(e.target.checked)}
                    />
                    Authorize Discounts
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={canRecipes}
                      onChange={(e) => setCanRecipes(e.target.checked)}
                    />
                    Manage Recipes & Costing
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={canPurchases}
                      onChange={(e) => setCanPurchases(e.target.checked)}
                    />
                    Manage Suppliers & Purchases
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={canShifts}
                      onChange={(e) => setCanShifts(e.target.checked)}
                    />
                    Manage Shifts
                  </label>
                </div>
              )}

              {editing && (
                <label className="flex items-center gap-2 text-xs font-semibold">
                  <input
                    type="checkbox"
                    checked={isActive}
                    onChange={(e) => setIsActive(e.target.checked)}
                  />
                  Account Active
                </label>
              )}
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setShowModal(false)} className="px-4 py-2 text-sm text-kilifi-chocolate-soft">
                Cancel
              </button>
              <button
                onClick={handleSave}
                className="rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark"
              >
                Save User
              </button>
            </div>
          </div>
        </div>
      )}

      {pwTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg text-kilifi-chocolate">
              Change Password — {pwTarget.username}
            </h3>
            {pwError && <div className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700">{pwError}</div>}
            {pwSuccess && <div className="rounded-xl bg-emerald-50 px-3 py-2 text-xs text-emerald-700">{pwSuccess}</div>}
            <div className="space-y-3 text-sm">
              <div>
                <label className="block text-xs font-semibold mb-1">New Password (min 8 characters)</label>
                <PasswordInput
                  value={pwValue}
                  onChange={(e) => setPwValue(e.target.value)}
                  placeholder="Enter new password"
                />
              </div>
              <label className="flex items-start gap-2 text-xs text-kilifi-chocolate-soft">
                <input
                  type="checkbox"
                  checked={pwConfirm}
                  onChange={(e) => setPwConfirm(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  Confirm password reset for <strong>{pwTarget.full_name}</strong>. This immediately signs out all active sessions and logs an audit event.
                </span>
              </label>
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setPwTarget(null)} className="px-4 py-2 text-sm text-kilifi-chocolate-soft">
                Close
              </button>
              <button
                onClick={handleChangePassword}
                className="rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark"
              >
                Confirm Password Change
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg text-red-700">Delete User — {deleteTarget.full_name}</h3>
            <div className="rounded-xl bg-kilifi-cream-warm border border-kilifi-cream-border p-3 text-xs space-y-1">
              <div>
                <strong>Full Name:</strong> {deleteTarget.full_name}
              </div>
              <div>
                <strong>Username:</strong> {deleteTarget.username}
              </div>
              <div>
                <strong>Email:</strong> {deleteTarget.email || 'No email registered'}
              </div>
              <div>
                <strong>Role:</strong> {deleteTarget.role}
              </div>
            </div>
            <p className="text-xs text-kilifi-chocolate-soft">
              If this user has historical sales, purchases, shifts, or audit records, their account will be deactivated and all active sessions invalidated while preserving historical records.
            </p>
            {deleteError && (
              <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                {deleteError}
              </div>
            )}
            <div className="space-y-1">
              <label className="block text-xs font-semibold">Deletion Reason (Required)</label>
              <input
                type="text"
                value={deleteReason}
                onChange={(e) => setDeleteReason(e.target.value)}
                placeholder="e.g. Staff member left or duplicate account"
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 text-sm"
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteTarget(null)}
                className="px-4 py-2 text-sm text-kilifi-chocolate-soft"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting || deleteReason.trim().length < 3}
                onClick={handleDeleteUser}
                className="rounded-xl bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50"
              >
                {deleting ? 'Deleting...' : 'Confirm Delete'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
