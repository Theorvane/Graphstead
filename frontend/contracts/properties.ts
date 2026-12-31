/** Workspace property catalog and per-document property wire contract. */

export type PropertyType =
  "text" | "select" | "multi_select" | "number" | "date" | "checkbox" | "url";
export type PropertyOptionColor =
  "gray" | "blue" | "green" | "yellow" | "red" | "purple" | "pink" | "orange";

export const PROPERTY_TYPES: readonly PropertyType[] = [
  "text",
  "select",
  "multi_select",
  "number",
  "date",
  "checkbox",
  "url",
];

export const PROPERTY_OPTION_COLORS: readonly PropertyOptionColor[] = [
  "gray",
  "blue",
  "green",
  "yellow",
  "red",
  "purple",
  "pink",
  "orange",
];

export interface PropertyOption {
  value: string;
  color: PropertyOptionColor;
}

export interface PropertyDefinition {
  id: string;
  name: string;
  type: PropertyType;
  options: PropertyOption[];
  rev: number;
}

/** A collection-local field: local label with canonical global type and options. */
export interface CollectionField {
  id: string;
  name: string;
  type: PropertyType;
  options?: PropertyOption[];
}

export interface CollectionMembership {
  id: string;
  name: string;
  icon: string;
  collection_rev: number;
  content_rev: number;
  item_id: string;
  item_rev: number;
  properties: CollectionField[];
}

export interface NotePropertiesResponse {
  note_id: string;
  properties_rev: number;
  properties: Record<string, unknown>;
  definitions: PropertyDefinition[];
  collections: CollectionMembership[];
}

export interface NotePropertiesUpdate {
  note_id: string;
  properties_rev: number;
  properties: Record<string, unknown>;
  changed: boolean;
}

export interface CreatePropertyRequest {
  id: string;
  name: string;
  type: PropertyType;
  options?: PropertyOption[];
}

export interface UpdatePropertyRequest {
  expected_rev: number;
  name?: string;
  options?: PropertyOption[];
}

export interface PropertiesPort {
  list(): Promise<PropertyDefinition[]>;
  create(body: CreatePropertyRequest): Promise<PropertyDefinition>;
  update(id: string, body: UpdatePropertyRequest): Promise<PropertyDefinition>;
  getNote(noteId: string, signal?: AbortSignal): Promise<NotePropertiesResponse>;
  updateNote(
    noteId: string,
    body: {
      expected_rev: number;
      properties: Record<string, unknown>;
    },
  ): Promise<NotePropertiesUpdate>;
}
