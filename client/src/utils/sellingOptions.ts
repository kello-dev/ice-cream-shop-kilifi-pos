/**
 * Resolves product selling-option labels without altering pricing or database state.
 * Milkshakes use Small / Large; all other categories keep Plain / With Toppings.
 */
export function isMilkshakeCategory(categoryName?: string | null): boolean {
  return Boolean(categoryName && /^milkshakes?$/i.test(categoryName.trim()));
}

export function getSellingOptionLabels(categoryName?: string | null): {
  option1: string;
  option2: string;
} {
  if (isMilkshakeCategory(categoryName)) {
    return { option1: 'Small', option2: 'Large' };
  }
  return { option1: 'Plain', option2: 'With Toppings' };
}

export function getSellingOptionLabel(
  categoryName: string | null | undefined,
  hasToppings: boolean
): string {
  const labels = getSellingOptionLabels(categoryName);
  return hasToppings ? labels.option2 : labels.option1;
}

export function formatSellingOptionButtonLabel(
  categoryName: string | null | undefined,
  hasToppings: boolean,
  price: number
): string {
  const label = getSellingOptionLabel(categoryName, hasToppings);
  return `${label} KSh ${Number(price).toLocaleString()}`;
}
