import { expect } from 'chai';
import { parseHciId } from '../src/matter/hciId';

describe('parseHciId', () => {
    it('accepts the device numbers 0 to 255', () => {
        expect(parseHciId('0')).to.equal(0);
        expect(parseHciId('1')).to.equal(1);
        expect(parseHciId('255')).to.equal(255);
    });

    it('rejects numbers outside 0 to 255', () => {
        expect(parseHciId('-1')).to.equal(undefined);
        expect(parseHciId('256')).to.equal(undefined);
        expect(parseHciId('1e3')).to.equal(undefined);
    });

    it('rejects a value that is not a whole number as a whole', () => {
        expect(parseHciId('1.5')).to.equal(undefined);
        expect(parseHciId('255.9')).to.equal(undefined);
        expect(parseHciId('1junk')).to.equal(undefined);
    });

    it('treats an empty or non-numeric setting as no setting', () => {
        expect(parseHciId(undefined)).to.equal(undefined);
        expect(parseHciId('')).to.equal(undefined);
        expect(parseHciId('  ')).to.equal(undefined);
        expect(parseHciId('hci0')).to.equal(undefined);
    });
});
