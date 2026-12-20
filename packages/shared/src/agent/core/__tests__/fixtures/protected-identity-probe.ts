import { initializeProtectedIdentityHistory, withVerifiedReadFile } from '../../verified-read.ts';

initializeProtectedIdentityHistory();
const path = process.argv[2];
if (path) {
  try {
    await withVerifiedReadFile(path, () => {
      throw new Error('Unexpected authorization');
    });
  } catch (error) {
    console.log((error as Error).message);
  }
}
