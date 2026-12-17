export interface PublicCategory {
  id: string;
  name: string;
  description: string | null;
  has_toppings_option: boolean;
  requires_flavour: boolean;
  sort_order: number;
}

export interface PublicFlavour {
  id: string;
  name: string;
}

export interface PublicProduct {
  id: string;
  name: string;
  description: string | null;
  image_url: string | null;
  category_id: string;
  category_name: string;
  has_toppings_option: boolean;
  requires_flavour: boolean;
  flavour_id: string | null;
  flavour_name: string | null;
  base_price: number;
  toppings_price: number | null;
  plain_enabled: boolean;
  toppings_enabled: boolean;
  in_stock: boolean;
}

export interface PublicMenuPayload {
  categories: PublicCategory[];
  flavours: PublicFlavour[];
  products: PublicProduct[];
  generatedAt: string;
}
