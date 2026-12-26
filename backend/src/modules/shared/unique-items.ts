import { buildMessage, ValidateBy, type ValidationOptions } from 'class-validator';

/**
 * Whether a list holds every value once. Reads each item once, while
 * class-validator's `@ArrayUnique` searches the whole list again for every
 * item: twice as many items take it four times as long.
 */
export function hasUniqueItems(value: unknown): boolean {
  return Array.isArray(value) && new Set(value).size === value.length;
}

/** `@ArrayUnique()` with the same error message, on `hasUniqueItems`. */
export function UniqueItems(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy({
    name: 'uniqueItems',
    validator: {
      validate: hasUniqueItems,
      defaultMessage: buildMessage((eachPrefix) => `${eachPrefix}All $property's elements must be unique`, options),
    },
  }, options);
}
