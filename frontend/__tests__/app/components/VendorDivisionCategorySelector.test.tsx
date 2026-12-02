import React, { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import VendorDivisionCategorySelector from '@/app/components/VendorDivisionCategorySelector';
import { clearCategoryTaxonomy, setCategoryTaxonomy } from '@/lib/categoryTaxonomy';
import type { MajorMinorCategory } from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';

const TAXONOMY: MajorMinorCategory[] = [
  { majorCategory: 'IT', minorCategories: ['Computer', 'Laptop'] },
  { majorCategory: 'Mechanical', minorCategories: ['Compressors & Accessories', 'Valves'] },
];

function SelectorHarness({
  requireDivisionBeforeCategorySearch = false,
  divisionSelectValueMode = 'empty-prompt' as const,
  initialDivisions = [] as string[],
  uppercaseLabels = false,
  categoryRequired = true,
  divisionRequired = true,
  categoryGroups = TAXONOMY,
}: {
  requireDivisionBeforeCategorySearch?: boolean;
  divisionSelectValueMode?: 'empty-prompt' | 'primary';
  initialDivisions?: string[];
  uppercaseLabels?: boolean;
  categoryRequired?: boolean;
  divisionRequired?: boolean;
  categoryGroups?: MajorMinorCategory[];
}) {
  const [divisions, setDivisions] = useState<string[]>(initialDivisions);
  const [categories, setCategories] = useState<string[]>([]);
  const [query, setQuery] = useState('');

  return (
    <VendorDivisionCategorySelector
      idPrefix="harness"
      availableDivisions={['IT', 'Mechanical', 'Civil Works']}
      selectedDivisions={divisions}
      onAddDivision={(div) => {
        if (!divisions.includes(div)) setDivisions([...divisions, div]);
      }}
      onRemoveDivision={(div) => setDivisions(divisions.filter((d) => d !== div))}
      categoryGroups={categoryGroups}
      selectedCategories={categories}
      onAddCategory={(cat) => {
        const trimmed = cat.trim();
        if (trimmed && !categories.includes(trimmed)) setCategories([...categories, trimmed]);
        setQuery('');
      }}
      onRemoveCategory={(cat) => setCategories(categories.filter((c) => c !== cat))}
      categoryInputValue={query}
      onCategoryInputChange={setQuery}
      requireDivisionBeforeCategorySearch={requireDivisionBeforeCategorySearch}
      divisionSelectValueMode={divisionSelectValueMode}
      uppercaseLabels={uppercaseLabels}
      categoryRequired={categoryRequired}
      divisionRequired={divisionRequired}
    />
  );
}

describe('VendorDivisionCategorySelector', () => {
  beforeEach(() => {
    clearCategoryTaxonomy();
  });

  afterEach(() => {
    clearCategoryTaxonomy();
  });

  it('requires division selection before category search when configured, then filters and selects categories', () => {
    render(
      <SelectorHarness
        requireDivisionBeforeCategorySearch={true}
        divisionSelectValueMode="primary"
        uppercaseLabels={true}
        divisionRequired={false}
        categoryRequired={false}
      />
    );

    const input = screen.getByLabelText(UI_STRINGS.vendorCategorySelect.categoryLabel) as HTMLInputElement;
    expect(input).toBeDisabled();
    expect(screen.getByText(UI_STRINGS.vendorSelector.selectDivisionFirstHint)).toBeInTheDocument();

    // Pick IT division
    const select = screen.getByRole('combobox', { name: UI_STRINGS.vendorCategorySelect.divisionLabel });
    fireEvent.change(select, { target: { value: 'IT' } });
    expect(input).not.toBeDisabled();

    // < 3 chars shows hint
    fireEvent.change(input, { target: { value: 'co' } });
    expect(screen.getByText(UI_STRINGS.vendorCategorySelect.minCharsHint)).toBeInTheDocument();

    // >= 3 chars shows Matching Categories filtered to IT only
    fireEvent.change(input, { target: { value: 'com' } });
    expect(screen.getByText('Matching Categories (1)')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Computer/i })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Compressors/i })).not.toBeInTheDocument();

    // Also add Mechanical division -> both matches shown
    fireEvent.change(select, { target: { value: 'Mechanical' } });
    fireEvent.focus(input);
    expect(screen.getByText('Matching Categories (2)')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Compressors & Accessories/i })).toBeInTheDocument();

    // Escape closes suggestions
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();

    // Reopen via change and close on outside mousedown
    fireEvent.change(input, { target: { value: 'comp' } });
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();

    // Reopen and click Computer option
    fireEvent.focus(input);
    fireEvent.click(screen.getByRole('option', { name: /Computer/i }));
    expect(screen.getByRole('button', { name: 'Remove Computer' })).toBeInTheDocument();

    // Remove category tag and division tag
    fireEvent.click(screen.getByRole('button', { name: 'Remove Computer' }));
    expect(screen.queryByRole('button', { name: 'Remove Computer' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Mechanical' }));
    expect(screen.queryByRole('button', { name: 'Remove Mechanical' })).not.toBeInTheDocument();
  });

  it('supports Enter selection, Add Tag button, custom category addition, and master taxonomy fallback', () => {
    setCategoryTaxonomy([{ majorCategory: 'Civil Works', minorCategories: ['Back filing'] }]);
    render(<SelectorHarness categoryGroups={[]} />);

    const input = screen.getByLabelText(UI_STRINGS.vendorCategorySelect.categoryLabel);

    // Master taxonomy item lookup with no division selected
    fireEvent.change(input, { target: { value: 'Back' } });
    expect(screen.getByRole('option', { name: /Back filing/i })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('button', { name: 'Remove Back filing' })).toBeInTheDocument();

    // Selecting a division while categoryGroups is empty filters via master getMinorCategories
    const select = screen.getByRole('combobox', { name: UI_STRINGS.vendorCategorySelect.divisionLabel });
    fireEvent.change(select, { target: { value: 'Civil Works' } });
    fireEvent.change(input, { target: { value: 'Back' } });
    expect(screen.getByRole('option', { name: /Back filing/i })).toBeInTheDocument();

    // Custom category button when no match
    fireEvent.change(input, { target: { value: 'Custom Widget' } });
    expect(screen.getByText(UI_STRINGS.vendorCategorySelect.noMatches)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /\+ Add "Custom Widget" as custom category/i }));
    expect(screen.getByRole('button', { name: 'Remove Custom Widget' })).toBeInTheDocument();

    // Enter with no match adds custom category directly
    fireEvent.change(input, { target: { value: 'Direct Enter Cat' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('button', { name: 'Remove Direct Enter Cat' })).toBeInTheDocument();

    // Add Tag button commits current input
    fireEvent.change(input, { target: { value: 'Tag Button Cat' } });
    fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.vendorSelector.addTagButton }));
    expect(screen.getByRole('button', { name: 'Remove Tag Button Cat' })).toBeInTheDocument();
  });
});

