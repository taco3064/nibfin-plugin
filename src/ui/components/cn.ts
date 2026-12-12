/* Joins class names, a later Tailwind class winning over an earlier one, as shadcn/ui does. */
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export const cn = (...inputs: ClassValue[]): string => twMerge(clsx(inputs));
