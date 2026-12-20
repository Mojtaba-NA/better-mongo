/**
 * The Mongoose facade entry point. Importing `typedModel` from here keeps
 * the core entry (`strict-mongo`) free of any Mongoose dependency; this
 * subpath is for wrapping existing Mongoose models.
 */
export { typedModel, type TypedModel } from './facade.ts';
