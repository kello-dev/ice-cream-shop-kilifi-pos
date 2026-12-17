import { PublicProduct } from '../types/menu';

export function isMilkshakeCategory(categoryName?: string | null): boolean {
  return Boolean(categoryName && /^milkshakes?$/i.test(categoryName.trim()));
}

export interface ProductSellingOption {
  id: 'plain' | 'toppings';
  label: string;
  price: number;
}

export function getProductSellingOptions(product: PublicProduct): ProductSellingOption[] {
  const options: ProductSellingOption[] = [];
  const isMilkshake = isMilkshakeCategory(product.category_name);
  const plainLabel = isMilkshake ? 'Small' : 'Plain';
  const toppingsLabel = isMilkshake ? 'Large' : 'With Toppings';

  if (product.plain_enabled !== false) {
    options.push({ id: 'plain', label: plainLabel, price: product.base_price });
  }
  if (product.toppings_enabled && product.toppings_price !== null) {
    options.push({ id: 'toppings', label: toppingsLabel, price: product.toppings_price });
  }
  if (options.length === 0) {
    options.push({ id: 'plain', label: plainLabel, price: product.base_price });
  }
  return options;
}
