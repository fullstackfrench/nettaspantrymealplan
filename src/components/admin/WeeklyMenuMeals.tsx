'use client';

import { useState } from 'react';
import MealLibraryBrowser from './MealLibraryBrowser';
import { setMenuItem } from '@/app/admin/actions';
import type { Meal } from '@/lib/types';
import Dialog from '@/components/ui/Dialog';
import MealEditorForm from './MealEditorForm';

export default function WeeklyMenuMeals({ menuId, meals, includedIds }: {
  menuId: string;
  meals: Meal[];
  includedIds: string[];
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const included = new Set(includedIds);
  const eligible = meals.filter((meal) => meal.is_active || included.has(meal.id));
  const editing = meals.find((meal) => meal.id === editingId);

  const selectedMeals = meals.filter((meal) => included.has(meal.id));

  function renderMeal(meal: Meal, inMenu: boolean) {
    const isIn = included.has(meal.id);
    return (
      <div key={meal.id} className="flex flex-col gap-3 p-4 min-[420px]:flex-row min-[420px]:items-center">
        <div className="min-w-0 flex-1">
          <span className="block font-bold text-brand-plum">{meal.name}</span>
          {meal.subtitle && <span className="mt-1 block text-sm text-ink/55">{meal.subtitle}</span>}
          {!meal.is_active && <span className="status-badge mt-2 bg-clay-100 text-brand-brick">Hidden from customers</span>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" aria-haspopup="dialog" aria-label={`Edit ${meal.name}`}
            onClick={() => { setNotice(null); setEditingId(meal.id); }}
            className="min-h-11 flex-1 rounded-full px-4 py-2 text-sm font-bold text-brand-plum ring-1 ring-brand-plum/20 transition hover:bg-brand-plum/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-plum min-[420px]:flex-none">
            Edit
          </button>
          <form action={setMenuItem} className="flex-1 min-[420px]:flex-none">
            <input type="hidden" name="menu_id" value={menuId} />
            <input type="hidden" name="meal_id" value={meal.id} />
            <input type="hidden" name="include" value={String(!isIn)} />
            <button disabled={isIn && !inMenu} className={`min-h-11 w-full rounded-full px-4 py-2 text-sm font-bold transition min-[420px]:w-auto ${isIn && !inMenu ? 'bg-moss-600 text-white' : 'text-brand-plum ring-1 ring-brand-plum/20 hover:bg-brand-plum/5'}`}>
              {inMenu ? 'Remove' : isIn ? 'On the menu' : 'Add'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <>
      <p role="status" className="mt-3 text-sm font-medium text-moss-700">{notice}</p>
      <MealLibraryBrowser meals={eligible}>
        {eligible.map((meal) => renderMeal(meal, false))}
      </MealLibraryBrowser>
      <section className="admin-card mt-5 divide-y divide-brand-plum/10" aria-labelledby="menu-contents">
        <h3 id="menu-contents" className="p-4 font-display text-lg font-bold text-brand-plum">
          Meals on this menu ({selectedMeals.length})
        </h3>
        {selectedMeals.length ? selectedMeals.map((meal) => renderMeal(meal, true)) : (
          <p className="p-4 text-sm text-ink/60">No meals added yet. Search above and choose Add to start this menu.</p>
        )}
      </section>
      {editing && (
        <Dialog titleId="weekly-meal-editor-title" onClose={() => { if (!saving) setEditingId(null); }}>
          <header className="flex shrink-0 items-start justify-between gap-4 border-b border-brand-plum/10 bg-white px-5 py-4 sm:px-6">
            <div className="min-w-0">
              <h2 id="weekly-meal-editor-title" className="font-display text-xl font-bold text-brand-plum">Edit {editing.name}</h2>
              <p className="mt-1 text-sm text-ink/60">Changes update this meal in your library and any menus using it.</p>
            </div>
            <button type="button" disabled={saving} onClick={() => setEditingId(null)} aria-label="Close meal editor"
              className="admin-quiet-action shrink-0 disabled:opacity-50">Close</button>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-6 sm:px-6">
            <MealEditorForm key={editing.id} meal={editing}
              sizes={[...(editing.meal_sizes ?? [])].sort((a, b) => a.sort_order - b.sort_order)}
              onSavingChange={setSaving}
              onSaved={() => { setNotice('Meal changes saved.'); setEditingId(null); }} />
          </div>
        </Dialog>
      )}
    </>
  );
}
