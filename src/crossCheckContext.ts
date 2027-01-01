import {createContext,useContext} from 'react';
import type {Row} from './desktop';
export const CrossCheckContext=createContext<((row:Row)=>void)|undefined>(undefined);
export function useCrossCheck(){return useContext(CrossCheckContext)}
