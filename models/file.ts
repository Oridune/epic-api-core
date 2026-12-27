import e, { BaseValidator, inferInput, inferOutput } from "validator";
import { InputDocument, ObjectId } from "mongo";

// The apps open these with window.open, where a `javascript:` address runs as
// code. Anything but a web address is emptied, not refused, so that old builds
// and stored records keep working.
// Built on e.any(): `.extends()` drops a `.custom()` placed on e.string().
export const WebAddress = () =>
  e.any({ type: "string" }).custom((ctx) => {
    // Partial updates may leave it out.
    if (ctx.output === undefined && ctx.validatorOptions?.optional) return;

    // The models cast: a record without an address gets an empty one, as it
    // does with e.string().
    if (ctx.validatorOptions?.cast && ctx.output == null) return "";

    if (typeof ctx.output !== "string") {
      throw new Error("Invalid string has been provided!");
    }

    const url = ctx.output.trim();

    return /^https?:\/\//i.test(url) ? url : "";
  }).sample("") as unknown as BaseValidator<StringConstructor, string, string>;

export const FileSchema = e.object({
  _id: e
    .optional(e.instanceOf(ObjectId, { instantiate: true }))
    .default(() => new ObjectId()),
  createdBy: e.optional(e.instanceOf(ObjectId, { instantiate: true })),
  name: e.optional(e.string()),
  url: WebAddress(),
  mimeType: e.optional(e.string()),
  sizeInBytes: e.optional(e.number({ cast: true })),
  alt: e.optional(e.string()),
});

export type TFileInput = InputDocument<inferInput<typeof FileSchema>>;
export type TFileOutput = InputDocument<inferOutput<typeof FileSchema>>;
