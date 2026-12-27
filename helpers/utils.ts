// Never in a list of accounts. The screens that pay a store ask for its bank
// details by name; the owner reads them from GET /accounts/:id/.
export const AccountPrivateFields = {
  ibanNumber: 0,
  onePayNumber: 0,
  bankAccountName: 0,
  bankName: 0,
  financeClass: 0,
  financeClassLog: 0,
} as const;

export const allowPopulate = (
  regex: RegExp,
  project?: Record<string, number>,
) => {
  if (!project) return true;

  let positiveProjection = true;

  const keys = Object.entries(project).map(([key, value]) => {
    if (value === 0) positiveProjection = false;

    return key;
  });

  const match = keys.some((key) => regex.test(key));

  return positiveProjection ? match : !match;
};
