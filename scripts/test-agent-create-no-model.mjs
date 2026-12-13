import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const file = new URL('../app/agents/create/PageClient.tsx', import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
const page = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'CreatePageClient');
const submit = page.body.statements
  .filter(ts.isVariableStatement)
  .flatMap((node) => [...node.declarationList.declarations])
  .find((declaration) => declaration.name.getText(source) === 'handleSubmit');
assert.ok(submit?.initializer, 'Expected a submit handler in CreatePageClient');
const { outputText } = ts.transpileModule(`const handleSubmit = ${submit.initializer.getText(source)};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
});

async function submitBody(noModel, models, cpuCores = null, typedPorts = null) {
  let body;
  const ignore = () => {};
  await runInNewContext(`${outputText}\nhandleSubmit();`, {
    noModel, models, selectedModel: 'gateway-model', fallbacks: ['fallback-model'],
    agentName: 'Test agent', selectedTemplate: 'atlas', portRange: typedPorts ?? ' 3700-3709', portRangeOverride: typedPorts, memoryLimitMb: null,
    cpuLimit: { cores: cpuCores },
    setSubmitting: ignore, setStep: ignore, setErrorMsg: ignore,
    async fetch(_url, request) {
      body = JSON.parse(request.body);
      return Response.json({ error: 'Fixture response' }, { status: 400 });
    },
  });
  return body;
}

const agent = { name: 'Test agent', template: 'atlas' };
const models = [{ id: 'gateway-model' }];
assert.deepEqual(await submitBody(true, models), { ...agent, noModel: true });
assert.deepEqual(await submitBody(false, []), { ...agent, noModel: true });
assert.deepEqual(await submitBody(false, models), { ...agent, model: 'gateway-model', fallbacks: ['fallback-model'] });
assert.deepEqual(await submitBody(true, models, 1.5), { ...agent, noModel: true, cpuLimitCores: 1.5 });
// The suggested range stays out of the request: another create may have taken it meanwhile.
assert.deepEqual(await submitBody(true, models, null, ' 4500-4509 '), { ...agent, noModel: true, portRange: '4500-4509' });
assert.deepEqual(await submitBody(true, models, null, ''), { ...agent, noModel: true });
console.log('Create submits only the model fields for the chosen mode.');
