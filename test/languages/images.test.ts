import assert from 'node:assert/strict';
import { test } from 'node:test';

import { versionFiles } from '../../src/languages/declarations.ts';
import { imageDeclarations } from '../../src/languages/images.ts';
import { release, World } from './helpers.ts';

const read = (text: string) => imageDeclarations('Dockerfile', text).map(({ language, version, line, top }) => ({ language, version, line, top }));

test('the official images of the six languages are read, with their namespace spellings', () => {
  assert.deepEqual(read('FROM node:24.1.0\nFROM library/node:24\nFROM docker.io/node:24-alpine\nFROM docker.io/library/node:24.1'), [
    { language: 'node', version: '24.1.0', line: '24', top: [24, 1, 0] },
    { language: 'node', version: '24', line: '24', top: null },
    { language: 'node', version: '24', line: '24', top: null },
    { language: 'node', version: '24.1', line: '24', top: [24, 1, Number.MAX_SAFE_INTEGER] },
  ]);
  assert.deepEqual(read('FROM golang:1.27\nFROM golang:1.27.5-trixie\nFROM php:8.3.38-fpm\nFROM python:3.14.11-bookworm\nFROM eclipse-temurin:21-jdk-noble\nFROM eclipse-temurin:21.0.3_9-jre'), [
    { language: 'go', version: '1.27', line: '1.27', top: null },
    { language: 'go', version: '1.27.5', line: '1.27', top: [1, 27, 5] },
    { language: 'php', version: '8.3.38', line: '8.3', top: [8, 3, 38] },
    { language: 'python', version: '3.14.11', line: '3.14', top: [3, 14, 11] },
    { language: 'java', version: '21', line: '21', top: null },
    { language: 'java', version: '21.0.3', line: '21', top: [21, 0, 3] },
  ]);
  assert.deepEqual(read('FROM mcr.microsoft.com/dotnet/sdk:8.0.428-alpine3.24\nFROM mcr.microsoft.com/dotnet/aspnet:8.0\nFROM mcr.microsoft.com/dotnet/runtime:8.0.8-noble').map(({ line, top }) => [line, top]), [
    ['8.0', [8, 0, 428]],
    ['8.0', null],
    ['8.0', [8, 0, 8]],
  ]);
  assert.deepEqual(imageDeclarations('Dockerfile', 'FROM mcr.microsoft.com/dotnet/sdk:8.0.428-alpine3.24\nFROM mcr.microsoft.com/dotnet/aspnet:8.0.8\nFROM mcr.microsoft.com/dotnet/sdk:8.0.8').map(({ sdk }) => sdk), [true, undefined]);
  assert.deepEqual(read('FROM eclipse-temurin:8u514-b01-jre-noble\nFROM eclipse-temurin:21.0.13.1_2-jdk-noble').map(({ version, line, top }) => [version, line, top]), [
    ['8u514', '8', [8, 0, 514]],
    ['21.0.13.1', '21', [21, 0, 13, 1]],
  ]);
});

test('flags, aliases and lower case are handled', () => {
  assert.equal(read('from --platform=linux/amd64 node:24.1.0 AS build').length, 1);
  assert.equal(read('  FROM --platform=$BUILDPLATFORM --x=y node:24 as b').length, 1);
  assert.equal(read('FROM --platform=linux/amd64').length, 0);
  assert.equal(read('# FROM node:24\nRUN echo FROM node:24').length, 0);
});

test('what cannot be decided is skipped', () => {
  for (const text of [
    'FROM node@sha256:abc',
    'FROM node:24@sha256:abc',
    'FROM node:$V',
    'FROM node',
    'FROM node:lts',
    'FROM node:latest',
    'FROM localhost:5000/node',
    'FROM build',
    'FROM openjdk:21',
    'FROM mcr.microsoft.com/dotnet/runtime-deps:8.0',
    'FROM ghcr.io/x/node:24',
    'FROM index.docker.io/node:24',
    'FROM node:27.0.0-alpha.0.4.0-trixie',
    'FROM python:3.16-rc',
    'FROM golang:1.28rc1',
    'FROM golang:tip-20261212',
    'FROM python:3',
    'FROM python:3.16.0a3',
    'FROM eclipse-temurin:21.0.13.1.2.3-jre-noble',
    'FROM node:8u514',
    'FROM node:24 \\\n  AS x',
    'FROM node:24 `\n AS x',
  ]) assert.deepEqual(read(text), [], text);
});

test('at most 20 declarations per file', () => {
  assert.equal(read('FROM node:24.1.0\n'.repeat(30)).length, 20);
});

test('Dockerfiles, Containerfiles and go.mod are found by name, with their own limits', () => {
  const sha = (n: number) => n.toString(16).padStart(40, '0');
  const blob = (path: string, n: number, size = 5) => ({ path, type: 'blob', sha: sha(n), size });
  const names = ['Dockerfile', 'a/Containerfile', 'b/Dockerfile.dev', 'c/api.Dockerfile', 'd/containerfile.prod', 'e/go.mod'];
  const { files, capped } = versionFiles([
    ...names.map((path, at) => blob(path, at + 1)),
    blob('f/Dockerfile.dockerignore', 20),
    blob('Dockerfile.bak.dockerignore', 21),
    blob('node_modules/x/Dockerfile', 22),
    blob('.github/workflows/Dockerfile', 23),
    blob('g/Dockerfiles', 24),
    blob('go.mod.bak', 25),
    blob('big/Dockerfile', 26, 70000),
    blob('.nvmrc', 27),
    blob('.github/workflows/ci.yml', 28),
  ]);
  assert.deepEqual(files.map(({ path }) => path), ['.nvmrc', '.github/workflows/ci.yml', 'Dockerfile', 'a/Containerfile', 'b/Dockerfile.dev', 'c/api.Dockerfile', 'd/containerfile.prod', 'e/go.mod']);
  assert.deepEqual(files.slice(2).map(({ language, kind }) => [language, kind]), [
    [null, 'container'],
    [null, 'container'],
    [null, 'container'],
    [null, 'container'],
    [null, 'container'],
    ['go', 'go.mod'],
  ]);
  assert.equal(capped, false);
  const many = versionFiles(Array.from({ length: 25 }, (_, at) => blob(`d${String(24 - at).padStart(2, '0')}/Dockerfile`, at + 1)));
  assert.equal(many.files.length, 20);
  assert.equal(many.files[0]?.path, 'd00/Dockerfile');
  assert.equal(many.capped, true);
});

test('a Dockerfile and a go.mod are read by the check and listed with their file', async () => {
  const world = new World();
  await world.enable();
  world.files.set('Dockerfile', 'FROM node:24.1.0 AS build\nFROM nginx\n');
  world.files.set('svc/go.mod', 'module x\ngo 1.22\n');
  (world.languages as unknown[]).push({ language: 'go', readAt: '2026-12-22T00:00:00Z', releases: [], lines: [], advisories: [] });
  (world.languages as { releases: unknown[] }[])[0]?.releases.push(release('24.6.0'));
  assert.equal((await world.wake()).status, 202);
  await world.run();
  const [request] = world.requests();
  assert.equal(world.requests().length, 1);
  assert.ok(request?.body?.includes('### Node.js `24.1.0`'));
  assert.ok(request?.body?.includes('- `Dockerfile`'));
  assert.ok(!request?.body?.includes('go.mod'));
});
